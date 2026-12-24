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
voice-tool typecheck and tests; and **ten real browser/audio cases** on two local stacks:

| Stack profile | Workspace | Required scenarios |
| --- | --- | --- |
| `primary` (conversation flag enabled) | Personal | Confident, manual, hesitant and silence Interview; Elevate learner |
| `primary` (conversation flag enabled) | Fictional organization | Confident, hesitant and silence Interview; Elevate learner |
| `organizationManual` (conversation flag disabled) | Same fictional organization slug in the isolated second database | Manual Interview |

The policy (version 3) fixes these assignments; there is no configuration for replacing or excluding cases.
The runner completes the production-role check, then all three provider-free account preflights (including both
Personal logins), before starting any voice case. It validates each case and its evidence before starting the next
one, and repeats the production-role check after the last case. A blocked preflight, failure, missing report,
inconclusive result, or invalid evidence stops the gate with no automatic retries.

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
Each voice stack needs its own disposable database, local recording storage, LiveKit/Redis/egress, ports,
API, agent, web and original private authentication state, separate from the other stack and the test
fixtures. Start both from this checkout after selecting the release commit, with their own private runtime
configuration. Do not edit a shared env file, use root development kill scripts, or toggle any database flag
during the run: the runner and the candidate never change flags. On `primary`, enable `interview_conversation`
with the selected-user audience and grant it to the automatic Personal learner only. Organization Interview is
automatic there. On `organizationManual`, disable `interview_conversation` while keeping Interview access
enabled. Each stack's flag is checked and signed (*Fixture flags* below). The gate checks distinct local endpoints and private file references (distinct original regular files,
mode 600, no symlinks), application-reported modes, and exact-commit web/API/agent provenance. The operator must
separately verify database, storage, configuration and worker isolation; client evidence cannot certify those.
Provision fictional learners and a ready organization workspace in each stack, enable products and publish
questions, and authenticate through the normal login/picker UI. Keep accounts, cookies, provider credentials,
logs and recordings private, and enable no agent fault or candidate recovery probe for this matrix.

### Fixture flags (static stacks, signed evidence)

Each stack is a **static fixture**: its `interview_conversation` row is set once, when the stack is provisioned, and
nothing in the release runner, the voice tool or any test changes it. The policy fixes what each stack must show:

| Stack | `hidden` | `disabled` | `audience` | Interview mode it produces |
| --- | --- | --- | --- | --- |
| `primary` | `false` | `false` | `SELECTED_USERS` (granted to the automatic Personal learner) | automatic for that learner and organization workspaces; manual for the Personal manual learner |
| `organizationManual` | `false` | `true` | `SELECTED_USERS` | manual |

`enabled` is a legacy column the application ignores. It is recorded but not compared. The automatic/manual
modes the cases observe are still checked case by case (`interviewMode`), independently of these flags.

`fixture-flags.mjs` observes both stacks, read-only, **before the first voice case** and again **after the last case,
before the final production-role check and signing**. Each observation must:

- match the policy expectation;
- read successfully, which needs a single readable row and the grant set;
- show no unresolved ownership: the legacy advisory lock must be free, with no live or unidentifiable legacy owner lock
  and no legacy recovery record for that database (see *Legacy recovery tooling*).

The second observation must also show the same database, row version and grant set as the first. Its database must
contain every app session that the stack's cases created, which ties the observation to the database the stack
actually used. All four observations are part of the signed report, in a fixed order, and they must bracket every
case. `gate.mjs` checks all of this again when signing and when verifying.

**What the write detection shows, and its limits.**

- Each observation reads one read-only `REPEATABLE READ` snapshot containing:
  - the row's Postgres `xmin`, which is the transaction or subtransaction that created the visible row version;
  - `updatedAt`;
  - each grant's (user, `xmin`);
  - the server identity (`system_identifier` and database OID).
- **`xmin` is not a write counter or a history.**
  - Several updates in one transaction leave one `xmin`, and nobody else ever sees that transaction's intermediate
    states.
  - It is reliable for one thing: a committed `UPDATE`, or a `DELETE` and re-insert, creates a version stamped with
    the writer's id. A transaction that already committed the version seen first cannot write again.
- **The guarantee.** If both observations show the same `xmin`, no transaction committed a new version of the row
  between them. That includes raw SQL that leaves `updatedAt` alone, writes of identical values, and a change and
  change-back, whether in one transaction or several.
- **Not detected:**
  - a grant added and removed again between the observations, because the digest shows the set only at those two
    points;
  - writes to other tables;
  - uncommitted or rolled-back writes, which no reader saw;
  - reuse of a 32-bit transaction id, which needs about four billion transactions in between.
- **Maintenance:**
  - row locks, `VACUUM`, `VACUUM FREEZE`, `VACUUM FULL` and `CLUSTER` keep `xmin` and are correctly not treated as
    writes;
  - a dump and restore re-inserts every row, so it fails the run closed.
- The opt-in disposable-database test measures every one of these cases.

**Which database the stack used.** Finding a case's session in a database is supporting evidence only: a copy taken
after the run would contain it too. Both stacks are cloned from one source, so pre-existing rows prove nothing.
The binding therefore needs all of these:

- **The API's configured database.** Each case's signed application evidence carries the database the running API
  process was started with: its effective `DATABASE_URL`, with process environment taking precedence over
  `--env-file` and then `.env`, recorded by the voice tool as host, port and database only. It must equal that
  stack's `fixtureDatabaseUrl`. The runner checks this at preflight, before any case, and the gate checks it again.
- **Distinct servers.** Both observations of a stack must show the same server identity. The two stacks' identities
  must differ, so two ports forwarding to one database are refused.
- **Sessions.** Every case's session must be present and must have started within its case's window (±120 s
  clock allowance).

This shows how the API process was configured, not every connection it made. A process that changes its database
after start-up is outside the claim.

**Configuration.** Each stack in the private config sets `fixtureDatabaseUrl`: a loopback `postgresql://` URL naming
that stack's own database (the two must differ). Prefer a read-only role:
`GRANT SELECT ON "PlatformFeatureFlag", "UserFeatureGrant", "Session"`. It needs no other privilege, and advisory-lock
checks work for any role. Identities in the evidence carry host class, port and database name only, never credentials.

**Correcting a fixture.** When a check fails with a mismatch, correct the flag on that stack through its admin UI (or the
provisioning script) to the value in the table above, outside any run. Never during a run, and never on a shared
database to make a test pass. Then start a complete new run. Inspect first with
`node tools/release-regression/fixture-flag-status.mjs --config PRIVATE`, which prints expected and observed values,
row version, grant digest, advisory-lock state and any legacy record. It exits 1 if anything would block a run. It
never writes.

### Legacy recovery tooling

The durable flag-recovery design (branch `claude/voice-flag-recovery`, published but never merged) wrote records under
`~/.spashtai-private/voice-flag-recovery` (or `voice.flagRecoveryDirectory`) and held a Postgres advisory lock while it
changed the flag. Static stacks need none of that. Nothing in normal execution takes the lock or reads, writes or
replays a record.

- Detection is kept, because that branch can still be run against a fixture database. Any record for a stack's
  database, any unreadable record, any live or unidentifiable owner lock, or a held advisory lock blocks the run as
  unresolved ownership.
- To clear one, run `fixture-flag-status.mjs` (add `--legacy-dir DIR` for any other directory that was used).
  - If a record shows a recorded original, compare it with the policy table. Correct the flag manually only to the
    **policy expectation**: a recorded original from a mutating run is history, not the target.
  - Then archive the record outside the directory.
  - An owner lock is cleared only after its process has ended.
- A leftover without a record has no recoverable original. Nothing guesses one: set the policy value manually.

The legacy `--recovery reconcile` and `resolve` commands were **not** carried over:

- they replay recorded originals automatically, which static stacks must never do;
- no record exists on this runner;
- merged code never wrote one.

### Disposable-database check (opt-in)

`tools/release-regression/test-db/fixture-flags-postgres.test.mjs` is outside gate discovery. Run it only with
`FIXTURE_FLAG_TEST_DATABASE_URL` naming a **throwaway** local `spashtai_regression_flagtest*` database, as a role that
can create roles. It pushes the app schema and writes its own rows, including a temporary read-only role. Never point
it at a fixture, shared or application database.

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

### Advancing the trusted server from policy version 2 to version 3

The installed verifier correctly rejects a new policy digest. This policy version 3 replaces the single-stack matrix and
requires signed fixture-flag evidence and per-case session identity. Policy v2 reports, and reports from the earlier v3
draft without fixture-flag evidence (for example the unsigned Stage 5 runs at `2c8bcb6`), have a different digest and
are rejected with an explicit message. They can never be upgraded. After the complete new-policy run passes, fetch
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

### Provider-free development checks

From the repository root, run `node --test tools/release-regression/test/*.test.mjs` (this includes the
fixture-flag unit tests with a fake store).
From `tools/voice-test-candidate`, run `npm run typecheck` and `npm test`. These use synthetic reports, ephemeral
signing keys, local fixtures and stubbed providers; they neither start stacks nor certify real voice behavior.
Never run `regression:test` or `voice:test` for a provider-free review, and never invoke `production-role.mjs`
against the real host outside a release run. Use the common coordinator for shared execution.
