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

## Release the startup hold, then start a worker

```sh
node "$HOME/.spashtai-testing/spasht-test.mjs" status
# After confirming all pre-existing runs have finished:
node "$HOME/.spashtai-testing/spasht-test.mjs" release-hold --id HOLD_ID
```

The first installation adds a startup hold. Upgrades never add or release holds; an existing hold stays until
an operator confirms the protected runs it covers have entirely finished.

Several workers are safe: an atomic shared state lock and active reservation permit **one heavy job at a
time**. A second worker waits. This version deliberately does not increase voice concurrency or change
scenario durations. Faster isolated parallel lanes need separate measurement; 12 GB Docker memory alone is not
proof they are safe.

- `work` attempts at most one job, then exits. Queued jobs submitted later stay queued.
- `work --watch` keeps working in that terminal. It writes a heartbeat and survives transient errors.
- `work --service` is the launchd entry point (below). It refuses when started by hand.

## Unattended worker (macOS launchd)

Why jobs could stay queued: before this, a worker existed only while someone ran `work` in a terminal. One-shot
`work` exited after a single job. `work --watch` exited on its first transient error, such as a 3-second state-lock
wait. A worker whose terminal closed left its detached test running and the heavy slot reserved, so nothing
else could start until someone ran `recover` by hand.

The supervised worker is a per-user LaunchAgent, `com.spashtai.test-worker`. It runs
`~/.spashtai-testing/versions/COMMIT/cli.mjs work --service`. It always runs an immutable installed version, never
a mutable checkout.

- **Stop grace period.** `ExitTimeOut` is 6 hours: when launchd stops the job it waits up to that long between
  `SIGTERM` and `SIGKILL`, and the worker defers `SIGTERM` until its test finishes. This is a grace period, not
  a guarantee (see Limitations). An idle worker exits at once. `launchctl bootout` itself returns immediately;
  launchd finishes the stop in the background.
- **Startup and restart.** It starts at login and on installation. launchd restarts it only after an
  *abnormal* exit (`KeepAlive.SuccessfulExit=false`), at most every 30 s.
- **Restart-loop guard.** Five starts within 10 minutes write `service/stopped.json`. The worker then exits 0,
  so launchd stops restarting it. Status shows `SERVICE STOPPED` until an operator runs `service reset`.
- **Environment.** It has `HOME` and a fixed system `PATH` (for `git`/`ps`) only. Every job still runs with its
  own captured submitter environment. The service never supplies credentials, provider settings or test flags.
- **Unchanged checks.** The existing rules apply unchanged: holds, unmanaged-process detection, strict queue
  order, request identity, the exact-commit/tree recheck and canonical signature verification.
- **Node runtime.** A queued job submitted with a different Node runtime is reported, never skipped or blocked.
  Run a worker with that runtime, or cancel and resubmit.
- **Privacy access preflight.** Before claiming a job, a disposable child process checks it can read the
  checkout. A pending macOS privacy prompt therefore leaves the job **queued**, with an explanatory reason,
  instead of hanging a claimed job.
- **Interrupted jobs.** A job whose worker died is closed as **blocked** ("Worker interrupted; evidence
  preserved, no pass inferred", `recovery: automatic`). This happens only after the worker, its child and the
  child's whole detached process group have exited, and only if process inspection works. A running job with
  no recorded child is never closed automatically. Nothing is retried and no success is inferred. Partial
  evidence is left untouched.
- **Availability is not success.** Heartbeats, service start and successful submission are worker
  availability only. Only each job's own outcome, and for releases the canonical signed certificate, says
  anything about tests.

### Installation and activation

Install from a clean committed coordinator checkout. The installer refuses while a coordinated job is active.

```sh
node tools/test-coordinator/install.mjs
node "$HOME/.spashtai-testing/spasht-test.mjs" service install --dry-run   # review the plist (read-only)
node "$HOME/.spashtai-testing/spasht-test.mjs" service install --reason "First install"   # owner, interactive
node "$HOME/.spashtai-testing/spasht-test.mjs" service status
```

`service install` is owner maintenance (see below): it asks the owner to type a confirmation phrase in an
interactive Terminal and refuses while any test is active.

**One-time macOS privacy grant (required when checkouts live under `~/Documents`, `~/Desktop` or
`~/Downloads`).** A launchd process has no Terminal privacy grant of its own. Reading a protected folder
triggers a privacy prompt for the Node binary, and the read waits until someone answers it. Until access is
granted, the worker reports the job as waiting with the access reason, and the job stays queued.

1. Open System Settings > Privacy & Security > Files and Folders, and allow `node` the Documents folder. Full
   Disk Access also works. Only the Mac's user can do this; agents must not.
2. On Apple Silicon, Homebrew `node` is ad-hoc signed, so the grant may be tied to the exact build. After
   `brew upgrade node`, confirm access again with `service status`.

Upgrade: run `install.mjs` (this changes the launcher only and never touches the running worker). To move the
running service to the new version, the owner adds a hold, waits until `service doctor` shows no active test,
runs `service install --reason "..."`, then releases the hold. Use a hold, not `drain`, when the running worker
is an older version: older workers ignore drain records, and `drain` refuses in that case.

### Status and diagnostics

`status`, and `status --markdown` under "Worker availability", list every worker's mode, version, Node,
heartbeat age and current activity, plus these diagnostics:

| Diagnostic | Meaning |
| --- | --- |
| `QUEUED WITHOUT WORKER` | Queued jobs and no live worker heartbeat. |
| `NO CONTINUOUS WORKER` | Only a one-shot worker is active. Later queued jobs will strand. |
| `ORPHANED JOB` | A job's worker is gone. It is closed as blocked once its processes exit. |
| `SERVICE STOPPED` | The restart-loop guard stopped the service. |
| `SERVICE MAINTENANCE-DRAINING` / `-DISABLED` | The owner paused or stopped the service with a recorded reason. Do not undo it. |
| `SERVICE UNLOADED-UNEXPECTEDLY` | The plist is installed but launchd has not loaded it, and there is **no** maintenance record: it was stopped outside supported tooling. Report it to the owner; do not reload it. |
| `SERVICE LOADED-WITHOUT-HEARTBEAT` | launchd has it loaded but no worker heartbeat is live (often a restart after a crash). |
| `Worker … is waiting: …` | The hold, unmanaged run, runtime or privacy reason blocking the next start. |

`service status` adds the launchd state (`state`, `pid`, `runs`, last exit) and the log path. The log lives at
`~/.spashtai-testing/service/worker.log` (private) and holds fixed event messages only, never environment
values or raw errors.

### Troubleshooting a queued job (read-only)

```sh
node "$HOME/.spashtai-testing/spasht-test.mjs" status --markdown
node "$HOME/.spashtai-testing/spasht-test.mjs" service doctor
node "$HOME/.spashtai-testing/spasht-test.mjs" service status
```

`service doctor` takes no lock, writes no state and calls no mutating launchctl command. It lists the service
state and its reason, queued and active jobs, everything that blocks the next start (holds, unmanaged
processes, active job and its processes, Node mismatch, maintenance, worker wait reason), diagnostics and the
recent private service events. If the service is not running and **your own** job is queued, you may run a
one-shot `work` in your terminal; never disable, unload, reinstall, `kill` or `launchctl` the worker to get a
job started.

### Owner maintenance (drain, disable, resume, uninstall, reset, install)

Inventory of supported commands that can interrupt, replace or reverse the worker:

| Command | Effect | Refuses while a test is active |
| --- | --- | --- |
| `service drain` | Records maintenance `draining` under the state lock. The running job finishes normally; this version's service worker claims nothing new. Refuses if the running service worker is a different version. | No (it is the safe first step) |
| `service disable` | Reserves the queue, records maintenance `disabled`, then `launchctl bootout` + `disable`. | Yes |
| `service uninstall` | As disable, and removes the plist. | Yes |
| `service install` | Reserves the queue, writes a new plist, replaces a loaded worker (bootout, bootstrap). Ends any maintenance record (drain or disable). | Yes |
| `service resume` | Clears maintenance; re-bootstraps an installed, unloaded agent. | No (starts nothing early: queue rules apply) |
| `service reset` | Clears the restart-loop guard; kickstarts a loaded agent with no process. | No |

Every one of them requires `--reason "..."` (4–120 characters, one line, no secrets) and owner approval: the
Mac's owner types `<action> the shared test worker` in an interactive Terminal. With no terminal (an agent
shell, a pipe, CI) they refuse and change nothing. **Ordinary permission to run or fix tests is not
maintenance approval.** Agents must not run these commands, fake a terminal or pipe the phrase. Other
commands that could disturb a worker are also guarded: `work --service` refuses outside launchd,
`repair-lock` refuses while any worker heartbeat is live, and alternative service labels are refused for the
shared home (no competing installations). `plist`, `status`, `doctor`, `install --dry-run` are read-only.

Safe maintenance flow (owner):

```sh
S="$HOME/.spashtai-testing/spasht-test.mjs"
node "$S" hold --reason "Owner worker maintenance"          # every worker version stops claiming; note the hold id
node "$S" service doctor                                     # wait until no active job or unmanaged run
node "$S" service disable --reason "Upgrade coordinator"   # or: service install --reason ... for a version move
node "$S" service resume --reason "Upgrade done"            # after disable only; install ends maintenance itself
node "$S" release-hold --id HOLD_ID                          # new jobs may start again
```

`service drain` is an alternative to the hold when the running service worker is this version: it stops only
that worker's claims and leaves terminal workers free for their owners' jobs.

**No race with job starts.** `disable`, `uninstall` and `install` check for active jobs and unmanaged
voice/release processes before asking, then, after the confirmation, reserve the queue in one state-lock
transaction: they confirm that no job is starting or running and add a temporary hold (`Owner service ACTION
in progress`). Every worker version checks holds inside its own claim transaction, so nothing can start
between that check and the launchd operation. The unmanaged-process check is repeated with the queue
reserved. The hold is released when the operation succeeds. If launchd fails part-way, the hold is **kept**
(fail closed) and the error names it, so the owner inspects `service doctor` and releases it. A drain is
recorded under the same lock, and this version's service worker re-checks it inside its claim transaction.
These commands never touch jobs, owner holds, evidence or test processes.

**Private audit log.** `~/.spashtai-testing/service/events.jsonl` (mode 600) records each approved maintenance
action with its reason, each refused attempt, worker starts and stops (signal, whether maintenance approved
it), deferred terminations and unclean previous exits. Fixed fields only: no environment values, arguments or
raw errors. The maintenance record itself is `service/maintenance.json`.

### Crash versus maintenance

- **Unexpected crash or kill.** launchd restarts the worker (abnormal exit, at most every 30 s). The new worker
  records `previous-worker-exited-uncleanly`, closes an interrupted job as blocked once its processes have
  gone (no retry, no inferred pass), and continues. The restart-loop guard stops after 5 starts in 10 minutes.
- **A stray `SIGTERM` (for example `launchctl kickstart -k` or `kill`) during a test** is deferred: the worker
  lets the job finish, then exits. Without a maintenance record it exits 1, so a still-loaded agent restarts.
- **Owner maintenance** exits 0 and is never reversed automatically. Even if someone reloads the agent
  directly, a worker that finds a maintenance record claims nothing until the owner runs `service resume`.
- **Unloaded outside supported tooling** (`launchctl bootout`/`disable` run directly): launchd does not
  restart an unloaded agent and the coordinator deliberately does not reload itself, so it cannot fight a real
  maintenance action. Status reports `SERVICE UNLOADED-UNEXPECTEDLY` with the last recorded stop; the owner
  decides whether to `service resume`.

### Limitations

These are guards against accidental disruption by cooperating agents and scripts, not a security boundary.
Any software running as the same macOS user can still run `launchctl bootout`/`disable`, send `SIGKILL`
(which cannot be deferred), edit the plist or the state files, or fake an interactive terminal. Older
installed versions under `~/.spashtai-testing/versions/` stay executable, and an older checkout's installer can
repin the launcher to an unguarded version; the guards apply only through the current launcher.

The 6-hour `ExitTimeOut` is a grace period, not a guarantee. A direct `bootout` during a test normally lets
that test finish before the worker exits, but `SIGKILL`, `launchctl kill 9`, a forced logout, a shutdown or
restart, a crash, or a test running past the grace period still ends the worker. A test child is started
detached in its own process session, so it keeps running when the worker dies (checked with a synthetic
launchd agent). It keeps writing its evidence, but the coordinator then closes the job as **blocked** once
its processes have gone, and never infers a pass: resubmit for a fresh complete run. Versions installed
before these guards use launchd's short default timeout. Audit records exist only for actions that go
through the coordinator; direct `launchctl` use is visible only as an unexpected unload. Recovery after a
crash or reboot: check `status`; the service closes an interrupted job as blocked; resubmit for a fresh
complete run. Use `recover --job` only for a job with no recorded child, after inspecting its process tree.

Linux has no launchd. Run `work --watch` under a `systemd --user` unit with `Restart=on-failure` and
`Environment=HOME=… PATH=/usr/bin:/bin`. The same heartbeat, guard and recovery rules apply.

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
  A continuous worker (service or `--watch`) closes such a job as blocked only after all of its processes exit.

Keep private configuration, signing keys, auth and model caches in durable private directories, not `/tmp`.
Do not commit queue state, raw recordings, traces, logs or credentials. Retention is manual so evidence
is not silently deleted underneath another reviewer.

## Verify coordinator changes without real voice sessions

Run `node --test tools/test-coordinator/test/*.test.mjs`. The tests use disposable synthetic Git
repositories, ephemeral test-only signing keys, and trivial commands. They exercise concurrency, queued
revision/config drift, private output, holds, failed and unsigned releases, and focused/release separation.
`service.test.mjs` runs the real continuous worker loop in separate processes through a test-only harness against
synthetic homes. It covers kill-and-replace without duplicate execution, automatic blocked closure, holds, one
service instance, the restart-loop guard, environment preservation under a minimal launchd-like environment,
runtime and privacy waits, and the launchd definition. `maintenance.test.mjs` covers owner approval and its
refusal from non-interactive shells, active-job and unmanaged-run refusals, drain/resume, deferred termination,
crash versus maintenance exits, unclean-exit records, read-only doctor and the private audit log. It uses a fake
`launchctl`, a temporary LaunchAgents directory and the label `com.spashtai.test-worker.guardtest`; it never
touches the live service.
They do **not** certify application voice behavior. A bridge in the existing gate-test discovery includes
these tests in future complete release runs without removing any existing stage or scenario.
