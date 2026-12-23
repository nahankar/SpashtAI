# Mandatory production release regression

For shared execution across Codex, Copilot and other worktrees, use the
[common test coordinator](../test-coordinator/README.md). It queues the commands below without changing
this checkout's mandatory policy or deployment gate. Existing unmanaged runs finish unchanged; a startup
hold prevents new work from competing with them. Focused job completion never authorizes a release.

Every production application release needs a signed pass for its **full commit SHA and Git tree**.
`infra/ec2/deploy.sh` refuses a missing, invalid, stale (24 hours), wrong-commit or incomplete report
before installing dependencies, changing configuration, running migrations, publishing files or reloading processes.
Neither `SKIP_GIT_PULL`, `SKIP_HEALTH_WAIT` nor an invented skip-regression flag bypasses this check.

## Required checks

The suite also requires **production-role Bedrock checks before the builds and after the voice matrix**.
The exact-commit Python probe is streamed over host-key-verified SSH to the policy-pinned production EC2
instance. It uses IMDSv2 instance-profile credentials directly (never developer/test credentials), checks
the expected role and instance, and requests one tiny synthetic Nova Lite streaming response. This exercises
the currently enforced AWS guardrail permissions without opening a learner session or exposing credentials.
An incomplete/error/guardrail-blocked response, wrong identity, SSH failure, missing proof or stale final
check blocks signing. Both nonce-bound proofs are covered by the signed release report and policy digest.
This is a live permissions check, not a promise that AWS configuration cannot change after verification.
The canonical deployment script repeats the instance-role check locally at its existing signed-report
verification boundaries, so post-test IAM drift blocks deployment rather than silently publishing.

Set private `productionRoleCheck.sshKey` (mode 600 or 400). The production host must already have a trusted
SSH host key in the runner's known_hosts. No StrictHostKeyChecking bypass, alternate role, static AWS key,
policy disabling or skip flag substitutes for this stage. Keep the tiny synthetic provider usage bounded.

The fixed policy in `policy.mjs` requires gate self-tests; server build; web typecheck and build;
the complete server test suite including isolated database tests; web tests; agent tests;
voice-tool typecheck and tests; and **five real browser/audio scenarios in each of Personal and an
organization workspace**: confident, manual, hesitant and silence Interview, plus Elevate learner.

Voice scenarios must finish, save their data, appear in history, provide evaluation/analysis,
and have recordings that actually play and contain the learner's spoken replies. The running web,
API, agent and tool must all be verified at the exact clean release commit. Preflight alone,
timeouts, pending checks, skipped required tests, blocked and inconclusive outcomes cannot authorize deployment.
The runner checks the checkout before and after every stage and again before signing.

Four existing optional server tests for a separately hosted Bedrock fault emulator are excluded from
the required policy; no other skipped server tests are accepted. Normal evaluation is mandatory in
the real voice runs. This suite does not certify physical microphones, subjective coaching quality,
provider uptime in production, or complete end-to-end Replay/Prepare journeys. Existing server/web
tests cover their supported behavior; expand the fixed policy when adding dedicated browser scenarios.

## Prepare the isolated runner

Use a clean checkout and install locked dependencies with `npm ci` and
`npm --prefix tools/voice-test-candidate ci`. Install the pinned agent requirements in a private venv,
and the voice tool's browser and audio prerequisites described in its README.

Copy `config.example.json` to a private location and set paths and credentials there. Do not commit it.
Use isolated local PostgreSQL databases at the safety-checked URLs in the example; migrate all five
databases before testing. These databases are disposable fixtures and must never contain production data.
The voice application needs a **separate** disposable database, local LiveKit, and a web/API/agent stack
started from this checkout after selecting the release commit. Do not use root development kill scripts
when other worktrees are active. Provision fictional automatic and manual learners, a ready organization
workspace, enabled products and question bank; authenticate through the normal login/picker UI.
Use separate Personal and organization accounts: joining an organization restricts Personal access.
The automatic learner must exercise automatic Interview and the manual learner manual controls.
Organization manual/automatic mode is currently controlled by the global `interview_conversation` flag.
The release fixture controller switches that flag between scenarios in an explicitly named isolated
`spashtai_regression_*` local database with a workspace named `Release regression lab`. It cannot point at
production. The candidate itself never changes flags; all five cases remain mandatory. Supply
`voice.fixtureDatabaseUrl` using the fixture administrator, while the running application uses a separate
restricted runtime role.

### Fixture-flag recovery

Configure `voice.fixtureFlagBaseline` (`hidden`, `enabled`, `disabled` booleans and `audience`): the value the
flag must have whenever no run owns it. Derive it from the fixture contract, not from the database (see
*Migrating a private configuration* below). Optionally set `voice.flagRecoveryDirectory`. The default is
`~/.spashtai-private/voice-flag-recovery`, a private directory (mode 700) that only this user may own. The
runner refuses a configuration without a complete baseline.

`flag-recovery.mjs` makes every flag change durable and recoverable:

- **One owner per fixture database.** Two locks are taken. The recovery directory's atomic owner lock
  serializes its record file; a dead owner's lock (pid and start time no longer match, on this host) is taken
  over, and an owner recorded on another host is never assumed dead. A **Postgres session advisory lock in the
  fixture database** excludes owners from every other checkout, recovery directory, OS user or host targeting
  that database; it ends with its owner's connection, including after `SIGKILL`. `localhost`, `127.0.0.1` and
  `::1` bind the same records.
- **Reconcile first.** An unresolved record is reconciled before a new run reads the original. Then the
  current value must equal the configured baseline, so a leftover value is never adopted as the original.
  That includes a value left by a run killed before this protection existed, or by a run whose record is in
  a different recovery directory.
- **Write ahead.** The original, and each intended value **with the exact `updatedAt` the run will write**, are
  written to a private, fsynced, checksummed record before the change. The change is a compare-and-set on the
  observed values, audience and `updatedAt` that writes that planned `updatedAt`. Restoration is also a
  compare-and-set, is read back and verified, and only then is the record deleted.
- **Intervening changes fail closed.** A row whose value or `updatedAt` this run did not write is someone
  else's, even when the value is identical (a change away and back, or another writer setting the very value
  this run intended just before a crash). It is never overwritten; the record is kept and the error says how
  to resolve it. If someone else has already put the original value back, the record is cleared without
  rewriting their row. Records are bound to host, port, database and workspace id, with no credentials. A
  corrupt, tampered or misplaced record, an unsafe directory, or an unreadable database fails closed.

Limits: detection relies on `updatedAt` advancing on every write, as Prisma does. A raw SQL writer that
leaves `updatedAt` unchanged and restores an identical value cannot be detected. If the database connection
holding the advisory lock drops mid-run, exclusion lapses for the rest of that run; the compare-and-set chain
still refuses to overwrite anything it did not write.

When restoration happens:

| Event | When the flag is restored |
| --- | --- |
| Completion, scenario failure, scenario timeout | Immediately, before the matrix exits |
| `SIGTERM`/`SIGINT`/`SIGHUP` (including the runner's stage-timeout `SIGTERM` to the process group) | Before exit. The scenario child is stopped within 5 s, inside the runner's 10 s escalation window |
| `SIGKILL`, a crash, power loss or reboot | **Not immediately.** At the next reconciliation: the canonical runner after a failed organization stage, the runner before the next voice groups, the next matrix start, or `--recovery reconcile` (from the same recovery directory) |
| Intervening change, unverifiable restore, corrupt record, unreachable database, a leftover with no record in this directory | Never automatically. **Operator action** is required, and any record stays until then |

The canonical runner checks independently of the matrix. Each check requires a private, readable recovery
directory with no unresolved or corrupt record, no owner (an unreadable lock counts as an owner, and the
database-wide lock must be free), and the flag at the baseline:

- `before-voice`, after reconciling a dead owner's record;
- `after-voice-personal`, which must also show the same `updatedAt` as `before-voice`: the Personal group
  depends on the global flag, so nothing may write it then;
- `after-voice-organization`, before that stage can pass;
- `before-signing`, ahead of the final production-role proof (its 120 s window is unchanged), which must show
  the same `updatedAt` as `after-voice-organization`.

These four observations are **signed evidence** under policy version 3. The verifier requires all four, in
order, inside the run, at one value, with both `updatedAt` equalities. A report without them, including any
policy version 2 report, is rejected with an explicit message. Anything unresolved blocks signing.

#### Migrating a private configuration

Do this for every private release config before its first run at this version. Nothing here changes a flag.

1. **Derive the baseline from the fixture contract, not the database.** The required Personal matrix needs
   the automatic learner in automatic Interview and the manual learner in manual Interview on the same global
   row. `conversationAccess` (`apps/server/src/interviews/practice/access.ts`) returns false when the row is
   hidden or disabled, and true for everyone when the audience is `EVERYONE`. So Personal can only pass with
   `hidden: false`, `disabled: false` and `audience: "SELECTED_USERS"`, with `interview_conversation` granted
   to the automatic learner only (the provisioning contract in `tools/voice-test-candidate/README.md`).
   `enabled` is kept equal to `!hidden && !disabled` (admin route `apps/server/src/routes/admin/feature-flags.ts`,
   seeding in `apps/server/src/lib/featureFlags.ts`), so it is `true`.
   The baseline is therefore
   `{ "hidden": false, "enabled": true, "disabled": false, "audience": "SELECTED_USERS" }`.
   Do **not** use the migration or application default (`hidden: true, disabled: true`): that is production's
   pilot-off default, and it fails every automatic Personal scenario.
2. Add it as `voice.fixtureFlagBaseline` in the private config. Keep `voice.flagRecoveryDirectory` the same
   for every config that targets one fixture database (or leave it unset for the default), so a record left
   by one run is reconciled by the next.
3. Read-only check: `--recovery status` (below) prints any pending record, the current row, whether another
   client owns it, the baseline and `atBaseline`. Run it with each recovery directory that has ever been
   configured for that fixture.
4. If `atBaseline` is false and no record is pending, the row was left changed without a record (for example
   by a run killed before this protection existed). Confirm no voice run is active, inspect the row, and have
   the fixture owner set it to the baseline in the fixture database (for example the admin feature-flag page of
   the isolated fixture stack). The tooling never adopts the current value.
5. If a record is pending, use `--recovery reconcile`, or `resolve` after inspection.

Operator commands, all bound to the private config's fixture:

```sh
node tools/release-regression/voice-matrix.mjs --config PRIVATE --context organization --recovery status
node tools/release-regression/voice-matrix.mjs --config PRIVATE --context organization --recovery reconcile
# after inspecting the fixture database, when reconciliation refused:
node tools/release-regression/voice-matrix.mjs --config PRIVATE --context organization --recovery resolve \
  --record RECORD_ID --action restore-original    # or keep-current
```

For a corrupt record, inspect the flag, set it to the baseline yourself if needed, then remove the named record
file. `tools/release-regression/test-db/flag-recovery-postgres.test.mjs` is an opt-in check against a
**disposable** Postgres (`FLAG_RECOVERY_TEST_DATABASE_URL`). Never point it at a shared database.
Keep these accounts, cookies, provider credentials, logs and recordings private.

The signing key is an Ed25519 private key, mode 600, outside the repository. Protect access to the runner
and signing key: a person who can use that key can attest a release. Production trusts only its public
counterpart at `/opt/spashtai-release-gate/public-key.pem`, provisioned by an administrator outside Git.
Never accept a public key supplied by a report or deployment environment variable. Rotate this trust key
through the administrator when runner access changes.

## Test and deploy one exact commit

1. Commit all source and documentation changes, then start the isolated app from that clean commit.
2. Submit with `npm run regression:test -- --config /private/release-runner/config.json` (optionally
   `--public-key /private/trusted-public-key.pem`; default `~/.spashtai-release/public-key.pem`). This queues
   the exact clean candidate; submission success does **not** mean tests passed. Follow the returned job
   through the common coordinator and explicitly start its worker when operator holds may safely release.
   The worker runs this checkout's canonical `run.mjs` with local browser/network access.
   Required stages are sequential, bounded and cannot be selected or waived. Raw stage logs remain
   owner-only in ignored `.release-regression/runs/`; voice evidence is in ignored tool `runs/`.
3. A failure writes an **unsigned** blocked report and exits nonzero. Diagnose it; do not manufacture a pass.
   Source changes require a new commit and a complete new run. Successful runs alone write `release-pass.json`.
4. Push that exact commit to `main`. Copy the signed pass to a private production path (not the web root).
5. On EC2, run `RELEASE_COMMIT=<full-sha> RELEASE_REPORT=/private/path/release-pass.json bash infra/ec2/deploy.sh`.
   The script fetches main and refuses if it is newer or different. It fast-forwards only to the attested commit,
   rechecks the signature and tree after checkout, and rechecks immediately before publication.

Do not use ad hoc build/rsync/PM2 deployment commands as an alternative. Repository scripts cannot prevent
a privileged administrator from bypassing them; restrict production shell/deployment access accordingly.
No hosted CI runner or branch protection is implied by this implementation. The canonical deployment gate
is enforced by the EC2 script; it does not depend on a green GitHub badge or a previous successful release.

For initial installation, update only these release-control/tooling files on the server without building,
migrating or restarting the application, and provision the public trust key. This activates the guard while
leaving the currently running application intact. The next application deployment must carry its own pass.
Older checkouts without this script must not be used to deploy.

### Advancing the trusted server to a new policy version (1 to 2, 2 to 3)

The old verifier correctly rejects a new policy digest. Version 3 (signed fixture-flag recovery evidence) needs
this same one-time procedure: the server's version 2 verifier refuses a version 3 pass, and nothing may weaken it. After the complete new-policy run passes, fetch
the exact tested main commit on EC2 without changing its checkout. Extract **only** its `verify.mjs`,
`gate.mjs`, `policy.mjs` and `production-role.mjs` into a private temporary verification directory using
`git show FULL_SHA:path`; never accept a key or verifier from the report itself. Run that exact-commit
verifier with the fixed `/opt/spashtai-release-gate/public-key.pem`, signed pass, expected full SHA and
`--root /opt/spashtai`. This checks the new mandatory production-role evidence as well as every old stage.
Stop if verification, clean-source/overlay checks, main SHA, backup or active-session safeguards fail.
With no live sessions, preserve overlays and a validated private database backup, fast-forward the checkout
to that already-verified commit, then invoke its canonical `infra/ec2/deploy.sh` with the same report and
commit. Do not build, migrate, publish or reload outside that script. The script verifies everything again
and runs the new local instance-role probe before deployment. Do not weaken the old verifier, change the
trusted key, suppress a stage or reuse an earlier policy's report to perform this one-time control upgrade.

`npm run regression:gate-tests` tests the gate without starting voice sessions or touching production.
`npm run regression:verify -- --report <file> --key <public-key> --commit <full-sha> --root <checkout>`
is a diagnostic; the deployment script always uses the fixed production trust-key path.
