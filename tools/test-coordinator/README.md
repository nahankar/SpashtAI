# Common testing for Codex, Copilot and other agents

This is a **local coordination layer**, not another test suite or deployment gate. It starts the
selected clean checkout's own `tools/release-regression/run.mjs`, with that checkout's current policy,
then invokes its `verify.mjs` against the trusted public key. It never signs, edits, combines or
relabels release evidence. Existing mandatory tests and `infra/ec2/deploy.sh` are unchanged.

## One-time installation and safe adoption

From a committed clean coordinator checkout, run `node tools/test-coordinator/install.mjs`.
The immutable installed version and queue live in `~/.spashtai-testing/` (directories 700, files 600).
Installation starts **no** worker, test, application, container or deployment. It installs a startup
hold. Keep it until all previously started unmanaged Copilot/Codex heavy tests finish. Do not stop,
restart, adopt or invalidate those runs to adopt the queue. Their original reports remain independent.

All agents and terminals on this Mac use the same command, even from older branches:

```sh
node "$HOME/.spashtai-testing/spasht-test.mjs" status --markdown
```

The development checkout also exposes `npm run test:coordinate -- ...`. Prefer the installed command
across worktrees; it does not add tracked files to a release candidate under test.

On main after adoption, root `npm run regression:test -- --config ...` and `npm run voice:test -- ...`
are queue-submission entry points too. They print the job ID and an explicit **SUBMITTED ONLY** notice;
exit 0 means the request was queued/joined, never that tests passed. Follow the job. The worker invokes
the canonical release runner or developer voice package directly, avoiding recursive submissions.
`voice:preflight` remains a lightweight prerequisite check, not a release pass. No arbitrary branch's
test entry points are rewritten while it is running. Do not run raw heavyweight tool commands outside
the queue to bypass a hold. Set `SPASHT_TEST_OWNER` to label npm requests with your client name.

The coordinator is Mac/Linux tooling (uses `ps` and POSIX process groups). Use Node 20+.
It is not a multi-machine scheduler. Production shell access and signing-key custody remain separate.

## Submit a release; another agent can join and follow it

```sh
node "$HOME/.spashtai-testing/spasht-test.mjs" submit \
  --root /absolute/clean/release-checkout \
  --config /absolute/private/release-config.json \
  --public-key "$HOME/.spashtai-release/public-key.pem" \
  --owner Copilot --label "Personal access release"

node "$HOME/.spashtai-testing/spasht-test.mjs" follow --job JOB_ID --seconds 60
```

Configuration and auth files must be private (600). Follow prints changes only and never starts work.
Status omits configuration contents, auth state, command arguments, and environment values. Private raw
logs stay in `~/.spashtai-testing/jobs/JOB_ID/runner.log`; inspect/redact before sharing them.
Do not put secrets in labels. The state contains private local paths and fingerprints; keep it private.

Matching **in-flight** requests join one job. Identity includes real checkout path, full commit/tree,
profile, configuration contents, referenced auth/signing-key content, app/provider `.env` files,
verification key, Node version/path and material inherited environment. IDE display variables are ignored.
Each new job saves its submitted process environment in an owner-only `jobs/JOB_ID/environment.json`
(600 under 700 directories). It may contain inherited credentials: never share/commit it or the private
state directory. The worker uses that captured environment, so running it from another IDE/npm shell
cannot substitute different credentials or test flags. Different submissions with different material
environments remain distinct; a changed environment snapshot blocks execution. Only the standard
configuration/auth files are read again to detect drift. Delete snapshots manually with other private
job artifacts after their evidence-retention period, never while a job is active.
Different stacks/configs/branches are not equivalent. Use the same private runner environment and config
from all clients; meaningful differences in PATH/provider environment intentionally prevent deduplication.
No completed pass is cached or reused automatically. A new submission after completion creates a new run.

Before starting and after execution, the worker rechecks identity. Drift blocks the job; it does not test
another commit or rewrite the queued request. Keep a queued checkout and its credentials stable, or cancel
and resubmit. Avoid changing cookies in the middle of an attested run. Different profile results never merge.

## Release the startup hold, then explicitly start one worker

```sh
node "$HOME/.spashtai-testing/spasht-test.mjs" status
# After confirming all pre-existing runs have finished:
node "$HOME/.spashtai-testing/spasht-test.mjs" release-hold --id HOLD_ID
node "$HOME/.spashtai-testing/spasht-test.mjs" work --watch
```

Without `--watch`, `work` attempts at most one job. Several workers are safe: an atomic shared state lock
and active reservation permit **one heavy job at a time**. A second worker waits. This initial version
deliberately does not increase voice concurrency or change scenario durations. Faster isolated parallel
lanes can be added separately after measurement; 12 GB Docker memory alone is not proof they are safe.

The worker also checks for recognizable unmanaged voice/release processes and refuses launch if process
inspection fails. This is defense in depth, not perfect discovery: arbitrary wrappers and gaps between
legacy commands cannot be identified reliably. An operator hold covers the **entire** legacy run. All new
heavy tests must use the queue to coordinate reliably. No wrapper can prevent a same-user agent bypassing it.
The coordinator never stops shared services, changes feature flags, resets fixtures, switches branches,
deploys, or provisions credentials. Prepare and verify the isolated stack before submitting a job.

## Focused checks during development

Use focused checks to find problems before committing to a full release run. A private plan is an explicit
argv list; no shell expansion occurs. Commands can have side effects: only submit plans you have reviewed
and authorized. Do not encode credentials in command arguments. Each step requires a bounded timeout.

```json
{
  "steps": [
    {
      "argv": ["npm", "--workspace", "apps/server", "test", "--", "src/example.test.ts"],
      "cwd": ".",
      "timeoutMinutes": 10
    }
  ]
}
```

Replace the example test with the actual relevant tests. Real voice diagnostics can be explicit steps
using the documented voice-tool CLI for that checkout, with its normal private auth and local endpoints.
Never use injected transcripts or seeded outcomes in place of spoken validation. Focused jobs also need
a clean committed checkout, so their evidence has an unambiguous revision.

```sh
node "$HOME/.spashtai-testing/spasht-test.mjs" submit --profile focused \
  --root /absolute/clean/checkout --plan /absolute/private/focused.json --owner Codex
```

Focused success is `completed`, **never** `passed` or deployment-eligible. Full releases always run all
current mandatory checks again. Ready changes may be combined into a release commit by their owners;
this system never merges branches automatically. Only the final exact commit's complete signed pass
can authorize its deployment, and production revalidates that pass, policy, tree and freshness.

## Shared status, recovery and VS Code

`status` emits a common JSON report; `status --markdown` renders a readable table with elapsed time,
revision, owner, current stages and evidence paths. `follow --job ID` is read-only and works for any client.
The report is a navigation aid, never a substitute for canonical certificate verification at deployment.

Open `tools/test-coordinator/testing.code-workspace` in VS Code for named tasks to submit release/focused
jobs, view the queue, follow a job and start a worker. It uses the installed shared command and prompts for
target checkout/private config paths. It does not edit or install anything in active target checkouts.
Repository `AGENTS.md` and `.github/copilot-instructions.md` document the same workflow for future work.
When preparing handoff instructions for Copilot, Cursor, Claude or any other agent, explicitly tell it
to submit future heavy tests to the common queue and follow a matching job. Preserve existing pre-adoption
runs unchanged and retain the startup hold until those entire runs finish. Do not change a tested commit
mid-run to adopt this workflow. Older active sessions are not retroactively reconfigured. Supported command
entry points coordinate cooperating agents; they are not a security boundary against an administrator
directly launching commands. No additional Cursor or Claude rule files are required.

- `hold --reason "..."`: pause future starts while unmanaged work owns resources. Does not stop a job.
- `cancel --job ID`: queued jobs only; never kills a running process.
- `recover --job ID`: mark an interrupted job **blocked** only after its worker and direct child exit.
  Check for any remaining descendant voice/runner processes and preserve a hold until they finish.
  A worker interruption never infers success from partial evidence. A new full release run is required.
- `repair-lock`: explicit maintenance for a crashed short state transaction. Stop all coordinator workers
  first; inspect `state.lock/owner.json`. A live/permission-inaccessible owner is never unlocked.
  There is no automatic age-based lock stealing or expiry that could overlap long voice sessions.
- Closing the worker terminal may leave its detached child working. Do not start duplicates or kill
  unrelated processes; inspect status/logs before recovery. Workers never silently retry failed jobs.

Keep private configuration, signing keys, auth and model caches in durable private directories, not `/tmp`.
Do not commit queue state, raw recordings, traces, logs or credentials. Retention is manual so evidence
is not silently deleted underneath another reviewer.

## Verify coordinator changes without real voice sessions

Run `node --test tools/test-coordinator/test/core.test.mjs`. The tests use disposable synthetic Git
repositories, ephemeral test-only signing keys, and trivial commands. They exercise concurrency, queued
revision/config drift, private output, holds, failed and unsigned releases, and focused/release separation.
They do **not** certify application voice behavior. A bridge in the existing gate-test discovery includes
these tests in future complete release runs without removing any existing stage or scenario.
