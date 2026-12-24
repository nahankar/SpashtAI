# Can Personal and organization voice groups run in parallel? (assessment, 2026-12-23)

> **Update (2026-12-24):** the global-flag blocker below describes origin/main's `voice-matrix.mjs`. Branch
> `claude/static-stack-flag-evidence` replaces it with static per-stack fixtures and signed, read-only flag evidence
> (`docs/STATIC-STACK-FLAG-EVIDENCE.md`). Execution stays sequential, and the resource findings below still apply.

**Verdict: unsafe on current resources. Plausibly safe after the changes listed below, but only after one
bounded, owner-approved experiment.**

**Status: recommendation only.** No runner, policy, gate, coordinator or service behaviour was changed, and no
voice or paid provider session was started for this assessment.

## Sources inspected (read-only)

- **Canonical runner.** `origin/main` (6e76f00) and candidate 7e6aaf8 carry byte-identical (same git blob)
  `tools/release-regression/{run,policy,voice-matrix,gate,verify,production-role}.mjs` and
  `tools/voice-test-candidate/src/`. Policy v2 has 13 stages.
- **Unattended worker.** `tools/test-coordinator/{core,service}.mjs` on this branch.
- **Stack structure.** `.release-regression/private/stack.sh` in the release checkout. Only its structure was
  read; credentials were redacted.
- **Run evidence.** `report.json` and `workflow.json` metadata (scenario, outcome, start time, duration) for
  every `tools/voice-test-candidate/runs/release-*` directory in the workspace's worktrees. No recordings,
  transcripts or secret values were read into this document.
- **Host snapshot.** `ps`, `lsof`, `docker ps/stats/info`, `sysctl`, `top` and the Ollama `/api/ps` listing,
  taken while a release was running.

## How a release runs today (verified in source)

- **Fixed order** (`policy.mjs:5-6`):
  1. `gate-tests`
  2. `production-role-permissions`
  3. Builds and tests
  4. `voice-personal`, then `voice-organization`
  5. `production-role-permissions-final`
- **Everything is sequential.** `run.mjs` awaits each stage. The voice groups run in
  `for (const context of ['personal','organization'])` (`run.mjs:88`). Each group has a 150-minute timeout.
  At the timeout, the stage's process group is killed.
- **Five required scenarios per group, in series** (`voice-matrix.mjs:33-42`): confident-interview,
  manual-interview, hesitant-interview, silence-interview and elevate-learner. Each has a 25-minute timeout,
  and the first failure stops the group.
- **Acceptance per group** (`run.mjs:93-111`; `gate.mjs:40-67`):
  - exactly 5 passed `workflow.json` files with 5 distinct scenarios;
  - microphone and received WAV files for every report;
  - `validateVoice` for each scenario. It checks commit, clean tool, target, workspace, and exactly one
    verified web, API and agent built from the release root.
  - The whole evidence bundle is hashed into `evidenceDigest`.
- **Signature.** The Ed25519 signature covers commit, tree, policy digest, outcome and every stage's digests.
- **What `verify.mjs` rejects:** a wrong tree, commit or policy; a report older than 24 h; missing, duplicate
  or failed stages; and role proofs that are stale or predate the run. The final role proof must be within
  120 s of `finishedAt` (`gate.mjs:82-86`).
- **Ordering is not signed.** The payload has no per-stage timestamps. Stage order is enforced only by the
  sequential runner and that 120-second rule.
- **Coordinator relationship.** The unattended worker runs the whole canonical runner as **one** heavy job and
  verifies its single new signed pass. It never splits or combines evidence.

## Isolation: what is actually shared

| Resource | Personal vs organization today | Basis |
| --- | --- | --- |
| Web, API and signal processes and ports | **Shared**: one of each per stack | Verified (`stack.sh` starts one each on fixed ports) |
| Application database and fixtures | **Shared**: the API database is also `fixtureDatabaseUrl` | Verified (`stack.sh`, private config structure) |
| Global `interview_conversation` flag | **Shared and mutated.** The org matrix sets `disabled:true` for manual-interview, and `conversationAccess` reads that single row for every user (`voice-matrix.mjs:33-35`; `apps/server/src/interviews/practice/access.ts:58-62`). | Verified. **This is a correctness blocker.** |
| LiveKit server, Redis, egress, room dispatch | **Shared**: one per stack, automatic dispatch | Verified |
| Agent allocation | **Shared**: one `main.py dev` process, `num_idle_processes=1`, `initialize_process_timeout=30` (`apps/agent/main.py:2941-2946`). The gate and preflight require exactly one agent per LiveKit. | Verified. Cold-spawn behaviour under load is not measured. |
| Learner accounts and auth files | **Separate**: personal auto/manual and org auto/manual | Verified (config structure) |
| Workspace selection | Org uses `/w/<slug>` plus a header; Personal uses none | Verified. This is logical separation only, not infrastructure isolation. |
| Org `concurrentVoice` quota | Applies to the org workspace only (`workspaces/quotas.ts:15-18`) | Verified. It must allow at least one session. |
| Browser profiles | **Separate**: a fresh headless Chromium context per scenario | Verified |
| Microphone, playback and recording capture | **No OS audio device**: WebAudio virtual microphone, fake media flags, muted output. Candidate speech is written to a file by `say -o`. | Verified. Physical devices are not a constraint. |
| App recordings (`LOCAL_AUDIO_PATH`) | **Shared** per stack | Verified |
| Candidate speech-to-text (port 8011, Docker) | **Shared host-wide**, also used by other checkouts | Verified. Capacity under parallel load is unknown. |
| Candidate response model (Ollama `gemma4:12b`, port 11434) | **Shared host-wide** | Verified. Parallel-request behaviour is unknown. |
| AWS Transcribe, Polly and Bedrock | **Same credentials** for both groups and for other checkouts (compared by hash only) | Verified. Quota headroom is unknown. |
| API rate limits | Disabled in development | Verified |
| API and agent logs | **Shared files** per stack. Each scenario saves a sanitized 256 KB tail from its start offset. | Verified. That parallel runs would interleave and truncate is inferred. |
| Evidence and report directories | **Separate** per group (`runs/release-<commit>-<context>-<ms>`) | Verified |
| Cleanup and recovery | Per account (close unfinished sessions, delete rooms by name). No global reset was found. An interrupted runner signs nothing. | Verified; the cleanup search was partial |
| CPU, memory and Docker | During a release: 18 cores at 56 % idle; **35 of 36 GiB used, 0.2 GiB free, 11 GiB compressed**; Docker VM 12 GiB with **54 running containers** from many stacks | Measured snapshot. A second full stack lacks headroom unless idle stacks are retired. |

## Measured timing baseline (all release-matrix group attempts found)

| Commit | Personal group (wall min) | Organization group (wall min) | Job total |
| --- | --- | --- | --- |
| bf1d055 | 28.0 | 28.0 | about 61 |
| 78d237c | 28.7 | 29.0 | 63.1 (queue) |
| 6e76f00 | 28.8 | 29.9 | 62.5 (queue) |
| 7e6aaf8 (`04fa6dd5`) | 27.7 | blocked on the 3rd scenario's preflight | 40.2, blocked |
| 7e6aaf8 rerun (`ba49bf4d`) | 27.5 | 30.0 | 61.3 (queue, passed) |
| Earlier 2f2641e / d5c957d / 40cec6a | 28.1, 28.9, 28.4, 28.6, 30.5, 29.4 | 27.9 | Not complete passes |

Wall time is measured from the stage's start timestamp to the last workflow write. Scenario durations come
from `report.json` `durationMs`.

- **Complete passing groups:**
  - Personal: 11 passes in 13 full-group attempts, **27.5–30.5 min** (median about 28.6). The two failures were
    Elevate scenarios.
  - Organization: 5 passes in 9 full-group attempts, **27.9–30.0 min**. The others
    were a hesitant failure, a silence failure (one group ran 43.9 min wall), an inconclusive Elevate and a
    preflight block. Some of these occurred while defects were being fixed.
- **Scenario times are stable:**

  | Scenario | Minutes |
  | --- | --- |
  | confident | 5.6–6.4 |
  | manual | 1.8–2.3 |
  | hesitant | 5.6–6.3 |
  | silence | 5.6–6.3 |
  | Elevate | 5.7–8.3 |

  Interviews are wall-clock bound by the app's 5-minute practice timer, so they cannot be compressed.
- **Non-voice stages:** about 3.5–5.4 min in total. For example, `ba49bf4d` reached voice 3.5 min after it started.

## Estimated savings and uncertainty

- **Sequential today:** about 4 min, then Personal about 28.6, then organization about 28.9, which is about
  **61–63 min**.
- **Ideal parallel:** about 4 min plus the longer group (about 30) plus the final role check, which is about
  **33–35 min**. That saves roughly **27–29 min (about 45 %)**.
- **Realistic range:** contention on speech-to-text, Ollama, CPU and memory is unmeasured. A 10–25 % slowdown
  of the voice stages gives about 37–42 min, saving **20–25 min**.
- **Failure cost:** any contention-induced failure costs a full rerun (about 35–62 min). If parallel execution
  added just 10 percentage points to the release failure rate, it would remove about 4–6 min of the expected
  saving.
- **Not in the estimate:** preparing a second stack is extra work outside the run. The queue still serialises
  whole releases, so throughput for several queued releases improves only by the same per-run saving.

## Changes that would make it safe (not implemented)

1. **A complete second stack per lane**, built from the same clean checkout. Each lane needs its own:
   - application database and fixtures, which fixes the global-flag blocker;
   - web, API and signal ports;
   - LiveKit, Redis and egress;
   - agent process;
   - log files and recordings directory.

   Different workspaces alone are not enough.
2. **Host-wide model services.** Give each lane its own speech-to-text container, or prove the shared one has
   capacity. Keep Ollama shared only if the experiment shows candidate reply gaps stay within baseline. The
   gaps are 7–10 s, against the app's automatic-finish silence of about 5 s.
3. **Resource headroom:**
   - Retire idle stacks, or use a second machine, to give at least about 4 GiB of free memory.
   - Have the runner refuse to start parallel mode below a configured memory and container threshold, and
     fall back to sequential mode with an explicit, signed `mode` field.
4. **Config and policy v3.** Each group carries its own `target`, `api`, `livekit`, `apiLog`, `agentLog` and
   `fixtureDatabaseUrl`. The policy digest changes, so no earlier pass can be reused.

## How a future canonical runner would do it

- **Order.** Keep `gate-tests` and `production-role-permissions` first, and builds and tests next, all
  unchanged.
- **Start.** Launch both `voice-matrix` processes at most two at a time, each in its own process group with its
  own 150-minute timeout. Wait with `Promise.allSettled`.
- **On the first group failure, stop the other group's process group.** Its evidence is preserved and
  recorded as failed, a pass is impossible, and this saves provider spend. Nothing is retried.
- **Validate each group independently** with the existing checks against its own lane target and workspace.
  Reject the release if any group is missing, failed, interrupted or timed out, or if workflows, reports or
  audio are incomplete or duplicated. In that case nothing is signed, and an interrupted runner never
  reaches signing.
- **Re-check after both groups finish.** Confirm the clean HEAD and tree, then run
  `production-role-permissions-final`, still within 120 s of `finishedAt`.
- **Add per-stage `startedAt` and `finishedAt` to the signed payload.** `gate.mjs` should then verify that the
  initial role check precedes both voice groups and the final role check follows both.
- **Sign one pass** for one exact clean commit and tree under the current policy digest, from inside the
  canonical runner only.
- **Coordinator and deployment are unchanged.** The coordinator and unattended worker still treat the whole
  release as one heavy job, verify the single new pass, and never split, combine or attest evidence.
  `infra/ec2/deploy.sh` and its signed exact-commit gate are unchanged.

## Bounded experiment before adoption (documented for later approval; not launched)

- **Prerequisites:**
  - the v3 runner on a development branch, under a clearly named development policy that can never authorize
    deployment;
  - two complete stacks prepared and preflighted;
  - at least 4 GiB of free memory;
  - no other release in the queue (submit through the common queue).
- **Runs:** two complete parallel release attempts, 10 voice scenarios each. Compare with the sequential
  baselines above.
- **Expected cost:** about 20 real voice scenarios (AWS Transcribe, Polly and Bedrock plus local Ollama and
  speech-to-text), similar to two normal releases. Wall clock is about 2 × 35–42 min plus stack setup.
- **Hard caps:** the existing 25-minute scenario and 150-minute group timeouts, no automatic retries, and a
  stop after the first failed attempt.
- **Measure:**
  - every scenario outcome;
  - candidate reply gap and evaluation latency against baseline;
  - AWS throttling or `AWS_ERROR_HTTP_STREAM_HAS_COMPLETED` occurrences;
  - agent dispatch latency;
  - host memory and CPU minima;
  - that each lane's logs contain only that lane's sessions.
- **Adopt only if** all 20 scenarios pass with no throttling and latencies stay within the baseline range.
  Otherwise keep the sequential runner.
