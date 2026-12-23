# Handoff: unattended shared test worker (2026-12-23)

**Branch:** `claude/unattended-test-worker`, based on `a073913`, the coordinator base already on `main`. It
merges cleanly into current `origin/main` (6e76f00).

**Commits:**

| Commit | Content |
| --- | --- |
| `dff7355` | Supervised worker, diagnostics, tests and docs |
| `cd3d1db` | Worker log kept owner-only |
| `42d4201` | First parallel-voice assessment |
| This documentation commit | Final assessment and this handoff |

**Follow-up: maintenance guards** (branch `claude/worker-maintenance-guards`). The worker was disabled twice
outside supported tooling on 2026-12-23. Disruptive `service` commands now need owner approval in an
interactive Terminal plus a reason, refuse while any test is active, and are recorded in a private audit log;
`service drain`/`resume` and the read-only `service doctor` were added; replacement reserves the queue with a
temporary hold so no worker version can start a job meanwhile; a stray `SIGTERM` is deferred until the running
test finishes (within a 6-hour launchd grace period, not a guarantee). See "Owner maintenance" and "Crash versus maintenance" in
`tools/test-coordinator/README.md`.

The parallel-voice assessment is in [PARALLEL-VOICE-ASSESSMENT.md](PARALLEL-VOICE-ASSESSMENT.md). Verdict:
**unsafe on current resources; plausibly safe after the specified changes and one approved experiment.**
Concurrency is not enabled.

## Problem fixed

- Before this change, a worker existed only while an agent terminal ran `work`.
- One-shot `work` exits after a single job.
- `work --watch` died on its first transient error, such as the 3-second lock wait.
- A dead worker left its detached test holding the single heavy slot until someone ran a manual `recover`.
- Status could not tell "no worker" apart from "waiting".

## What changed

| File | Change |
| --- | --- |
| `tools/test-coordinator/core.mjs` | Process-table orphan classification. Automatic **blocked** closure only after worker, child and the child's process group are gone, failing closed without `ps`; a running job with no recorded child is manual-only. Runtime-mismatch wait that never skips the head job. Out-of-process access preflight, so a macOS privacy prompt leaves the job queued instead of hanging. Worker heartbeats. Status `workers`, `diagnostics` and `note`; Markdown "Worker availability (not test results)". |
| `tools/test-coordinator/service.mjs` (new) | Continuous worker loop with backoff, single service instance and restart-loop guard (5 starts in 10 min writes `stopped.json` and exits 0). launchd plist pinned to an immutable installed version: `KeepAlive.SuccessfulExit=false`, `ThrottleInterval` 30, `HOME`/`PATH` only, owner-only log. `service install/status/disable/uninstall/reset/plist`. |
| `tools/test-coordinator/cli.mjs` | `work --service`, resilient `work --watch`, `service …` |
| `tools/test-coordinator/install.mjs` | Copies `service.mjs`. Only a first install adds a startup hold; upgrades never add or release holds. |
| `tools/test-coordinator/test/service.test.mjs`, `test/worker-harness.mjs` (new) | 12 synthetic process-level tests (harness is test-only, refuses non-synthetic homes) |
| `tools/test-coordinator/test/core.test.mjs`, `tools/release-regression/test/coordinator.test.mjs` | Installer fixture update; gate-tests bridge |
| `tools/test-coordinator/README.md`, `AGENTS.md` | Install, status, disable, recovery and the privacy-grant procedure |

Unchanged:

- one heavy job at a time;
- holds, unmanaged-run detection, queue order, request identity and exact-commit/tree checks;
- the captured submitter environment for every job;
- canonical signature verification;
- the release runner, policy and `infra/ec2/deploy.sh`.

## Activation status (runtime state, outside the repository)

- **Coordinator version `42d4201` installed** at about 12:00Z. The queue was empty, there were no holds, and
  protected job `04fa6dd5` had finished (blocked, its own preflight issue). Older versions are kept.
- **The Mac's user granted Node access to Documents.** A launchd probe then read a checkout and ran `git`.
- **`com.spashtai.test-worker` installed at 12:29Z**, pinned to `versions/42d4201…/cli.mjs`, `runs = 1`, with
  a live heartbeat. It waits correctly while another session's release `ba49bf4d` runs under that session's
  own worker.
- **This documentation commit is not installed.** The live service stays pinned to `42d4201`. The docs commit
  changes no runtime code.

## Verification

- **Earlier, on `cd3d1db`:**
  - the gate-test discovery (`node --test tools/release-regression/test/*.test.mjs`) passed 75/75 three times
    in a row;
  - the coordinator suite passed 41/41.
- **Real launchd self-test,** under a separate label with a synthetic home:
  - start;
  - a wait on the protected run;
  - SIGKILL, followed by a launchd restart after about 22 s;
  - a clean uninstall with no restart.
- **Common-queue focused jobs**, run by the live unattended service at 13:05–13:06Z, after another session's
  release finished:
  - `fe139a9f`, on this branch at `0f82914`: `node --test tools/release-regression/test/*.test.mjs` gave
    **75/75 passed** (`completed`; a focused completion is not a release pass).
  - `1b1f59cc`, on this branch merged with `origin/main` 6e76f00 (throwaway detached merge `830eb09`, never
    pushed, checkout since removed): **84/85**. All 14 coordinator and service tests passed against `main`'s
    policy-v2 fixtures.
- **Remaining failure.** `voice-fixtures.test.mjs` could not import `@prisma/client`, because the throwaway
  checkout had no `node_modules`. The file is unchanged by this branch, and it passes in full release
  gate-tests where dependencies are installed (for example, `ba49bf4d` today). Install dependencies before
  rerunning it.
- **The service has already worked end to end.** It ran queued jobs `31fd0eec` (another session's),
  `fe139a9f` and `1b1f59cc` in order and returned to "Queue empty". Worker availability is not a test result.
- **The commit after the checks changes documentation only.** It adds these results and one timing row.

## Integration verification before merging to `main` (2026-12-23)

**Tested candidate:** merge commit `36193618e99a2cb90afd41a738449c8dfbc2da0b` (tree `cc8d3809ae00`).
- First parent is `origin/main` `7e6aaf8b8e96232520495c1dc06032db8f68901e`.
- Second parent is `claude/unattended-test-worker` `23692172cd921bb570b8625512cac5cd9eb0e77e`.
- No conflicts. Only the 12 intended tooling and documentation files differ from `main`.
- Unchanged: release runner, policy, gate, verifier, voice matrix, production-role check, `apps/` and `infra/`.

**Clean integration checkout and setup:**
- A dedicated worktree with no `.env` files.
- `npm ci --no-audit --no-fund`, the locked equivalent of the documented `npm install`.
- `npm --workspace apps/server run prisma:generate` with `DATABASE_URL` unset. This generates the client only and
  makes no database connection.
- Between the two candidates, `main`'s new commit changed no lockfile, Prisma schema or tooling, so the same
  dependencies apply.

**Common-queue focused jobs, run by the unattended service:**

| Job | Commit | Command | Result |
| --- | --- | --- | --- |
| `3e8dbb5e` | `3619361` | `node --test tools/release-regression/test/voice-fixtures.test.mjs` | **2/2 passed**. This was the previously failing check. |
| `8f5d7912` | `3619361` | `npm run regression:gate-tests` (discovers `tools/release-regression/test/*.test.mjs`, including the coordinator bridge) | **86/86 passed** |
| `8f5d7912` | `3619361` | `npm run test:coordinate:check` (`tools/test-coordinator/test/*.test.mjs`) | **41/41 passed** |

- **Dependency explanation confirmed.** The earlier merged run (`1b1f59cc`, 84/85) failed only because the
  throwaway checkout lacked `@prisma/client`. With locked dependencies, the same file passes. The earlier
  count of 85 recorded the failing file as one test, and it contains two.
- **Earlier candidate, superseded because `main` advanced during verification.** Candidate `26e332c` on `main`
  6e76f00, and its record commit `ed18828`, gave identical results (jobs `59b1ee6d`, `712109a4`, `837ff67e`,
  `e0435ce1`).
- **Private logs:** `~/.spashtai-testing/jobs/<job-id>/runner.log`. Plans are in the integration checkout's
  ignored `.release-regression/private/`.

These are tooling checks only. They are not an application release pass and do not affect the canonical suite,
the signed exact-commit/tree attestation or `infra/ec2/deploy.sh`.

**The commit after `3619361` changes documentation only** (this section). It was rerun through the queue before
`main` was fast-forwarded.

## Known limitations

- **Stops are classified.** With the maintenance guards, a `SIGTERM` is deferred until the running test
  finishes, within launchd's 6-hour `ExitTimeOut` grace period (a grace period, not a guarantee against
  `SIGKILL`, logout, shutdown or a crash). It exits 0 only under an owner maintenance record; otherwise 1, so launchd restarts a still-loaded
  agent. A direct `launchctl bootout`/`disable` unloads it: nothing reloads it automatically, and status shows
  `SERVICE UNLOADED-UNEXPECTEDLY`. Only the owner runs `service resume`.
- **The "unmanaged" wait reason is broader than its name.** The worker's process probe also matches a
  *coordinated* job's runner or voice processes, so while another worker's job runs, the service reports
  "Existing unmanaged voice/release processes". This is cosmetic and safe.
- **One-shot `work` writes no heartbeat.** Its liveness shows only through the job's `workerAlive`.
- **The macOS privacy grant is tied to the Node binary.** After `brew upgrade node`, check `service status`. A
  missing grant appears as a waiting reason and leaves jobs queued.
- **Single machine only.** This is not a multi-machine scheduler, and the same user can still bypass the queue.

## Rules for the next agent

- **Use the common queue** for heavy checks:
  `node "$HOME/.spashtai-testing/spasht-test.mjs" status --markdown`
- **Join** matching active jobs. Preserve active runs, workers and holds.
- **Reuse the worker; never disrupt it.** Do not disable, unload, reinstall, reset, `kill` or `launchctl` the
  worker, and do not install a second service or label. These are owner maintenance actions; ordinary
  permission to test is not maintenance approval. Troubleshoot with the read-only `service doctor`. If the
  service is down and your own job is queued, run a one-shot `work` and report the outage to the owner.
- **Never** grant macOS privacy access, enable voice concurrency or start paid experiments without the owner.
- **Worker health, queue status, a pushed branch and focused completion are never a release pass.**
  Production requires the complete canonical suite, its valid signed exact-commit/tree pass, and
  `infra/ec2/deploy.sh`.

## Evidence locations (private; do not share raw)

- Queue state, job logs and the service log: `~/.spashtai-testing/`
- Timing evidence: `worktrees/*/tools/voice-test-candidate/runs/release-*/` (`report.json` and `workflow.json`
  metadata only)
- Passed-release certificates referenced:
  - `spashtai-goals-guardrail-release/.release-regression/runs/6e76f001…-1798001197063/`
  - `spashtai-personal-access-recovery/.release-regression/runs/78d237c8…-1797946226051/`
