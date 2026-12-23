# Issue: a killed organization voice matrix leaves `interview_conversation` mutated (2026-12-23)

**Type:** correctness issue in the existing **sequential** release runner. It is independent of parallel
voice testing.
**Status:** fixed on branch `claude/voice-flag-recovery` (not merged; see "Fix as implemented" below).
Release checks, signing and deployment controls are unchanged.

## Finding

`tools/release-regression/voice-matrix.mjs`, organization context:

1. It reads the platform-wide `PlatformFeatureFlag` row `interview_conversation` as `original` (line 31).
2. Before each scenario it updates that row (lines 34-35). For example, `disabled: true` for
   `manual-interview`.
3. It runs the scenario with a blocking `spawnSync` (line 40).
4. It restores `original` in a `finally` block (lines 43-48).

The file registers **no signal handler**. The canonical runner starts each stage as the leader of its own
process group (`run.mjs:38`, `detached: true`). At the stage timeout it sends `SIGTERM` to that group, then
`SIGKILL` 10 s later (`run.mjs:42-43`).

Node's default `SIGTERM` action ends the process **without running `finally`**. `SIGKILL` can never be handled.
In either case the flag keeps the value of the scenario that was running.

## Verification

- **Synthetic reproduction.** A script mirrors the structure above: it writes "mutated", runs a blocking
  `spawnSync`, and writes "restored" in `finally`, with no handler. Results:

  | Run | Final value |
  | --- | --- |
  | Uninterrupted | `restored` |
  | `SIGTERM` | `mutated` |
  | `SIGKILL` | `mutated` |

  No database, voice session or provider was used.
- **Source.** Lines as cited, on `main` b2519fd.

## Consequences

- **Verified mechanism:** the lane's fixture database keeps a scenario-specific global flag after a timeout or
  forced stop.
- **Inferred impact:**
  - The next organization run reads the mutated value as `original`, so its `finally` "restores" the wrong
    state, and the error becomes persistent.
  - The flag is global (`apps/server/src/interviews/practice/access.ts:59-60`), and Personal runs before
    organization in the same stack. So the next release's Personal group, and any manual testing on that
    stack, can run with interview conversation unexpectedly disabled. This can cause false failures. It
    could also hide a regression in whichever mode was left enabled.

  No recorded run has been shown to have hit this.
- **Other triggers:** a forced stop of the runner, worker or host, or a logout or shutdown during the
  organization group.

## Proposed fix (cleanup is reconciled, not assumed)

A signal handler alone is not enough: `SIGKILL`, a crash or a power loss skips it. The fix makes the next
run repair the state, and makes a release refuse to pass while the state is unverified.

1. **Durable restore journal before any mutation.**
   - Before the first update, write a private restore record. It holds the original `hidden`, `enabled` and
     `disabled` values, a run id, and a hash of the fixture database URL. Write it atomically and fsync it,
     in a private directory beside the runner configuration.
   - Delete the record only after a successful restore has been read back and verified.
2. **Reconcile on every start, before reading `original`.**
   - `voice-matrix.mjs`, `voice:preflight` and the canonical runner's pre-voice step each look for a pending
     record for that fixture database.
   - If one exists, restore the journaled values, read them back, then clear the record. The recovery is
     noted in private evidence.
   - If reconciliation fails, the stage is blocked. This fixes the "mutated value becomes original" chain.
3. **Prompt restore on a catchable stop.**
   - Replace the blocking `spawnSync` with an async child, so `SIGTERM`, `SIGINT` and `SIGHUP` handlers can
     run.
   - On a signal, forward it to the scenario child, restore the flag, and exit. All of this must finish
     inside the runner's 10 s escalation window, or the next start's reconciliation repairs it.
   - This is a fast path, not the guarantee.
4. **Independent check by the runner.**
   - After the organization stage ends, whether it passed, failed or timed out, the canonical runner (a
     separate process) compares the flag with the snapshot taken before the stage.
   - On a mismatch, or if a restore record is still pending, it reconciles and records a blocking cleanup
     failure. The runner never signs while a restore record is pending.
5. **Option to investigate: remove the global mutation.**
   - The manual scenario could use a learner whose access already excludes conversation, so the org matrix
     would not have to change a platform-wide row at all.
   - As the code stands this does not work for organization runs: inside a workspace data scope,
     `access.ts:62` returns `true` without checking per-user grants. Only Personal honours them. So this
     option needs an access-model change and product review.
   - It would also remove a blocker for parallel lanes.

**Tests (synthetic, no voice).**

- A stub matrix is killed with `SIGTERM` and with `SIGKILL` during a scenario. In both cases the next start
  reconciles the flag to its journaled original value.
- A pending record blocks signing.
- A failed reconciliation blocks the stage.
- An uninterrupted run leaves no record.

**Limits.** Between a forced stop and the next reconciliation, the fixture database stays mutated. Status
and preflight should report a pending restore record so people know. Restoration is therefore *eventual and
verified*, not guaranteed at the moment of termination.

## Scope

- This change touches only the voice-matrix fixture lifecycle and the runner's cleanup check. Every
  mandatory stage, scenario, signature check, exact-commit/tree binding and `infra/ec2/deploy.sh` stays as
  it is.
- Because it changes the canonical runner, it needs its own review and a complete signed release run
  before any production use.

## Fix as implemented (branch `claude/voice-flag-recovery`)

- **`tools/release-regression/flag-recovery.mjs`** implements the durable write-ahead protocol:
  - atomic owner lock with dead-owner takeover;
  - reconcile before reading the original;
  - a configured baseline that a leftover value must match;
  - fsynced, checksummed, target-bound records;
  - compare-and-set changes and restores, a verified read-back before clearing, and fail-closed errors.
- **`voice-matrix.mjs`:**
  - async scenario children instead of `spawnSync`;
  - a signal fast path that stops the child within 5 s and restores;
  - `--recovery status|reconcile|resolve` operator commands.
- **`run.mjs`** checks the flag independently:
  - before the voice groups (with reconciliation);
  - before `voice-organization` can pass;
  - after a failed organization stage (best-effort reconciliation, reported in the blocked reason);
  - before signing.
- **Tests:**
  - `test/flag-recovery.test.mjs` (gate discovery) uses real child-process SIGTERM/SIGKILL against a
    file-backed store.
  - `test-db/flag-recovery-postgres.test.mjs` is opt-in and runs against a disposable Postgres.
- **Not instantaneous.** After SIGKILL, a crash or a reboot, restoration happens at the next reconciliation.
  An intervening change, an unverifiable restore or a corrupt record needs operator action, which is
  documented in `tools/release-regression/README.md`.

## Review against `origin/main` 64111de (second commit on the branch)

A review of the first fix found these gaps, now corrected:

- **Competing owners across worktrees.** The owner lock lived in the recovery directory and the record key
  used the URL's host spelling. Two configs with different `flagRecoveryDirectory` values, different OS
  users or hosts, or `localhost` vs `127.0.0.1`, could each own the flag. Compare-and-set prevented silent
  overwrites, but both runs could change the flag and fail each other. Now a Postgres session advisory lock in
  the fixture database excludes every other client. Loopback spellings bind one target. An owner recorded
  on another host is never assumed dead.
- **Crash between change and confirmation.** An unconfirmed last intent matched any row with the intended
  value, so another writer's identical value, written after a crash, was treated as this run's and
  overwritten on reconcile. Each intent now records the exact `updatedAt` the run writes, and only that row is
  this run's (record schema 2).
- **Pre-sign check.** An unreadable directory lock passed it, the audience was not compared, and database-wide
  ownership was not checked. All three now block signing.
- **Evidence compatibility.** Exact commit and tree binding already prevents an older pass from certifying a
  newer commit. But the signed report recorded nothing about the flag, so the verifier could not tell whether
  the check ran, and the new required coverage did not change the policy digest. This went against the
  project's rule that a coverage change needs a new digest. Policy version 3 adds four signed fixture-flag
  observations: before the voice groups, after Personal, after organization, and before signing. They include
  the `updatedAt` equalities that prove nothing wrote the global flag during Personal or after the matrix
  restored it. Version 2 evidence is rejected with an explicit message. Production needs the documented
  one-time verifier advance.
- **Baseline.** It now includes `audience`. The README gives a migration derived from the fixture contract
  (`{hidden:false, enabled:true, disabled:false, audience:SELECTED_USERS}`), not from the current row and not
  from the application default.

Remaining limits: a raw SQL writer that leaves `updatedAt` unchanged and restores an identical value is
undetectable, and a dropped lock connection ends exclusion for that run (compare-and-set still protects).
