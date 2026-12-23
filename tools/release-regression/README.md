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
enabled. The gate checks distinct local endpoints and private file references (distinct original regular files,
mode 600, no symlinks), application-reported modes, and exact-commit web/API/agent provenance. The operator must
separately verify database, storage, configuration and worker isolation; client evidence cannot certify those.
Provision fictional learners and a ready organization workspace in each stack, enable products and publish
questions, and authenticate through the normal login/picker UI. Keep accounts, cookies, provider credentials,
logs and recordings private, and enable no agent fault or candidate recovery probe for this matrix.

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

The installed verifier correctly rejects a new policy digest (this policy version 3 replaces the single-stack matrix). After the complete new-policy run passes, fetch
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

From the repository root, run `node --test tools/release-regression/test/*.test.mjs`.
From `tools/voice-test-candidate`, run `npm run typecheck` and `npm test`. These use synthetic reports, ephemeral
signing keys, local fixtures and stubbed providers; they neither start stacks nor certify real voice behavior.
Never run `regression:test` or `voice:test` for a provider-free review, and never invoke `production-role.mjs`
against the real host outside a release run. Use the common coordinator for shared execution.
