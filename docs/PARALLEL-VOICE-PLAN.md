# Parallel Personal/organization voice testing: implementation plan and experiment proposal (2026-12-23)

**Status: proposal for owner approval, kept separate from the worker-guard merge.** Nothing here is enabled. No runner, policy, gate, stack or service
was changed, no stack was stopped and no voice or paid provider session was started. It builds on
[PARALLEL-VOICE-ASSESSMENT.md](PARALLEL-VOICE-ASSESSMENT.md). Parallel testing remains a priority:
"deferred" means sequenced behind the prerequisites below, not abandoned.

## 1. Re-verified constraints (source on `main` b2519fd, policy v2)

| Constraint | Evidence | Still true |
| --- | --- | --- |
| Voice groups run in series | `run.mjs:88` `for (const context of ['personal','organization'])`, each stage awaited | Yes |
| Org matrix mutates a **platform-wide** flag | `voice-matrix.mjs:28-35` updates `platformFeatureFlag` `interview_conversation` per scenario (`disabled` for manual-interview); `apps/server/src/interviews/practice/access.ts:59-60` reads that single `PlatformFeatureFlag` row for every user | Yes. **Correctness blocker for a shared database** |
| Flag restore is skipped on a timeout or forced kill | The restore is in `finally` (`voice-matrix.mjs:43-48`), the file has no signal handler, and the runner's timeout sends `SIGTERM` then `SIGKILL` to the process group (`run.mjs:42-43`). Reproduced synthetically for both signals | **Separate correctness issue** in the sequential runner, recorded on branch `claude/voice-matrix-flag-restore-issue` (`docs/issues/VOICE-MATRIX-FLAG-RESTORE.md`). It must be fixed first |
| One agent per stack with automatic dispatch | `apps/agent/main.py:2938-2946` `num_idle_processes=1`, `initialize_process_timeout=30`; automatic dispatch joins all new rooms | Yes |
| Shared per-stack logs and recordings | `apiLog`/`agentLog`/`LOCAL_AUDIO_PATH` are per stack, not per group | Yes |
| Host-wide speech-to-text and candidate model | STT container on 8011; Ollama `gemma4:12b` (8.1 GB, 100 % GPU, 32 K context) | Yes |
| Same AWS credentials for every lane and checkout | Transcribe, Polly and Bedrock | Yes; quota headroom unmeasured |
| Production-role checks | Initial check after `gate-tests`; final check after both voice groups; `gate.mjs:82-86` requires the final proof within 120 s of `finishedAt` and the initial one no earlier than 60 s before `startedAt` | Yes. **Ordering relative to the voice stages is not signed**; it is enforced only by the sequential runner |
| Failure handling | Any stage error writes `outcome: blocked`, signs nothing (`run.mjs:119-121`). No room, session or fixture cleanup beyond per-account cleanup at the next scenario's start | Yes |

## 2. Local feasibility (measured 14:39–14:44Z, one release running)

| Measure | Value | Reading |
| --- | --- | --- |
| Physical memory | 36 GiB; 35 GiB used, 15 GiB wired, 11 GiB compressor, 155 MB unused | Saturated |
| Swap | **27.6 of 28.0 GiB used** | Nearly exhausted |
| Swap activity over 30 s | about **3,500 pages/s in and 3,700 pages/s out (about 57–60 MB/s each way)** | Actively thrashing, not idle swap |
| `memory_pressure` free | 27 % | Misleading on its own; the swap rate is the real signal |
| CPU | 18 cores, 77 % idle, load 12–16 | Headroom exists |
| Docker | 12 GiB VM, 89 containers (50 running) | Many stacks resident |
| Ollama | `gemma4:12b`, 8.1 GB resident in unified memory | Largest single consumer |

**Ownership of resident stacks (read-only mapping; none of it belongs to this task):**

- `spasht-claude5-a-*` (LiveKit 7990, web 5693): the **running** Stage5 release (`aed94484`).
- `spasht-claude5-b-*` (LiveKit 8020, web 5694, started about 4 h ago): a second Stage5 stack in
  `spashtai-stage5-integration-6e76f00`.
- `spashtai-stage5-release-candidate`: two web processes on 5683/5684, about 33 h old.
- `spashtai-goals-guardrail-release`: web 5195, LiveKit 7976, about 10 h old.
- Databases and LiveKit for `rc5`, `rc5-manual`, `goals-final`, `goals-integrated`, `goals-review`,
  `release-*`, `personal-recovery`, `stage6`, plus the `infra/*` compose projects, and several Python agents
  aged 20–33 h. These are from other sessions or older threads.

Idle-looking does not mean unowned. None of this was stopped; retiring any of it needs its owner's
confirmation.

**Peak demand of one more lane** (estimate; RSS undercounts under this much swapping):

- Web, API and agent with a spawned job process: about 1–1.5 GiB.
- Headless Chromium per scenario: about 0.5–1 GiB.
- Postgres, LiveKit, Redis and egress: about 0.3–0.5 GiB.
- A dedicated STT container: about 0.7 GiB.

That is **about 3–4 GiB per added lane**, on a host that is already swapping about 60 MB/s.

**Conclusion: a second lane on this Mac is not feasible today.** Voice scenarios are latency-sensitive: the
app finishes an answer after about 5 s of silence, and the candidate's reply gap is already 7–10 s. Added
paging would turn contention into false failures. Local parallel becomes plausible only if the owner retires
enough confirmed-idle stacks to meet the readiness thresholds in section 5.

## 3. Options compared

| | A. Two isolated lanes on this Mac | B. Two dedicated runners |
| --- | --- | --- |
| Isolation | Per-lane DB, LiveKit/Redis/egress, agent, web/API ports, logs, recordings, STT; shared Ollama and AWS | Complete per machine, including Ollama and STT |
| Infrastructure cost | None | Two Apple-silicon Macs: candidate speech uses macOS `say -o`, and the GPU runs Ollama. Owned Mac minis, or cloud Macs (e.g. EC2 Mac dedicated hosts, 24 h minimum allocation; check current pricing) |
| Memory | Needs retirement of idle stacks first | Clean; size each with 32 GiB or more |
| One signed pass | Simple: one canonical runner process, one signing key, local evidence | Hard. To split **one** release across machines, the signer must trust remote evidence. That needs a new transfer and attestation design, which widens the signing trust boundary |
| Best use | Parallel groups **within** a release (about 20–25 min saved per release) | Parallel **releases** (each runner runs complete sequential releases; doubles queue throughput without changing the signing model) |
| Setup effort | Runner v3 plus lane config; resource gate | Machine provisioning, private config, signing key custody, a coordinator per machine (the queue is single-machine today) |

**Recommendation.** Implement A's runner changes now; they are needed by any design and cost nothing to
test. Run the paid experiment on whichever host first meets the readiness thresholds: this Mac after an
owner-approved clean-up, or **one** dedicated Mac running both lanes. That keeps the signer and all evidence
in one canonical process. Use B (two runners, each sequential) only if the goal becomes throughput across
many queued releases rather than the latency of one.

## 4. Smallest safe implementation (development branch; no paid runs needed to test it)

1. **Lane configuration (config v3).** `voice.lanes.personal` and `voice.lanes.organization` each carry
   `target`, `api`, `livekit`, `apiLog`, `agentLog`, `fixtureDatabaseUrl` and recordings path. The runner
   refuses lanes that share a database URL, LiveKit URL, port, log file or recordings path. This removes
   the global-flag blocker by construction.
2. **Prerequisite: the flag-restore fix.** Implement the journal-and-reconcile fix from the separate issue
   (`claude/voice-matrix-flag-restore-issue`). A signal handler alone is not enough, because `SIGKILL` and
   crashes skip it. Each lane reconciles its own fixture database at start, and the runner blocks signing
   while a restore is pending. It fixes the sequential runner today and ships first, on its own.
3. **Parallel voice stage.** Start both `voice-matrix` processes, each detached in its own process group with
   its own 150-minute timeout, and await `Promise.allSettled`. On the first failure, send `SIGTERM` to the
   sibling's group (`SIGKILL` 10 s later), **await its exit and its flag restore**, record it as `cancelled`,
   then throw. Never retry; never sign.
4. **Per-stage timestamps in the signed payload.** Add `startedAt`/`finishedAt` per stage. `gate.mjs` verifies
   that `production-role-permissions` finished before both voice stages started, and that
   `production-role-permissions-final` started after both finished. It keeps the 120 s rule. This makes the
   ordering a signed fact instead of a property of a loop.
5. **Resource admission gate.** Before starting parallel voice, sample `vm_stat` for 30 s. Fall back to
   sequential mode, recorded as a signed `voiceMode: "sequential"`, unless all of these hold:
   - swap-in plus swap-out at or below 1 MB/s;
   - swap used at or below 50 %;
   - `memory_pressure` free at or above 35 %;
   - the lane's STT and agent health checks pass.

   Sampling continues every 10 s during the voice stage, into private evidence.
6. **Policy v3** with the same 13 stages and 10 scenarios, plus `voiceMode` and the timestamps. The digest
   changes, so no earlier pass is reusable. A separate **development policy** marker that `verify.mjs`
   always rejects for deployment is used for the experiment.
7. **Synthetic tests** (no voice, no providers): stub `voice-matrix` processes that pass, fail, hang or are
   killed. Assert:
   - sibling cancellation;
   - the flag is restored on `SIGTERM`;
   - nothing is signed on any failure;
   - timestamp ordering is enforced by `gate.mjs`;
   - the admission gate's fallback;
   - lane-overlap refusal;
   - a tampered order or timestamp breaks the signature.

The coordinator, unattended worker, `deploy.sh` and the signed exact-commit/tree gate are unchanged: the
release is still one heavy job, one canonical process and one signature.

## 5. Bounded experiment (for approval; not launched)

**Prerequisites (all required; none is met today):**

- The flag-restore fix merged, and the step 4 changes on a development branch, with synthetic tests passing
  through the common queue.
- A host meeting the readiness thresholds for 10 minutes before the start: swap at or below 50 %, swap rate
  at or below 1 MB/s, `memory_pressure` free at or above 35 %. On this Mac that means owner-confirmed
  retirement of idle stacks. Ollama stays loaded.
- Two lanes prepared from the same clean commit and preflighted. Each has its own STT container, and every
  port, database, LiveKit, log and recordings path is distinct.
- No other heavy job queued or running. The experiment is submitted through the common queue as one job.
- The owner's explicit approval for the spend and the time window.

**Phases, with stop-on-first-failure and no retries:**

| Phase | What | Scenarios | Wall time |
| --- | --- | --- | --- |
| P1 pilot | `manual-interview` and `confident-interview` in both lanes at once (development policy) | 4 | about 10 min |
| P2 | One complete parallel development-policy release | 10 | about 35–42 min |
| P3 | A second complete parallel run, to check stability | 10 | about 35–42 min |
| P4 failure drill | Synthetic only: kill one lane's stub mid-run; verify cancellation, flag restore and that nothing is signed | 0 | minutes |

**Expected provider cost (UNVERIFIED estimate):** at most 24 real scenarios, about 2.5 times one normal release. Per scenario that
is about 5 minutes of AWS Transcribe streaming, a few thousand characters of Polly and a small amount of Bedrock
Nova Lite, which is roughly **$0.15–0.30 per scenario, under about $10 in total**. Ollama and STT are local.
These are unverified, order-of-magnitude figures from remembered list prices. They were not checked against
current AWS pricing or this account's billing. Confirm them before approval.

**Measurements (private evidence, compared to the sequential baselines):**

- Per-stage `startedAt`/`finishedAt` and voice-phase wall time. Target: about 30–36 min, against 57–59 min
  sequential.
- Per-scenario `durationMs` against the baselines (confident 5.6–6.4, manual 1.8–2.3, hesitant and silence
  5.6–6.3, Elevate 5.7–8.3 min).
- Candidate reply gap (p50/p95), agent dispatch latency, first agent audio, evaluation latency.
- Swap rate, `memory_pressure`, CPU idle and Docker memory every 10 s. Ollama request queueing and STT
  latency.
- AWS throttling, `AWS_ERROR_HTTP_STREAM_HAS_COMPLETED` and any 429/5xx.
- Isolation: each lane's API and agent logs contain only that lane's rooms, and each lane's flag equals its
  pre-run value afterwards.

**Success criteria (adopt only if all hold):**

- All 24 scenarios pass at the first attempt.
- No provider throttling.
- p95 reply gap and dispatch latency within the sequential baseline plus 1 s.
- Swap rate stays at or below 5 MB/s throughout.
- Isolation checks are clean.
- The failure drill proves cancellation, restore and no signature.
- The release wall time is at least 15 min shorter.

Any miss means the sequential runner stays canonical, and the result is documented.

**After success:** ship policy v3 with the admission gate, so a loaded host falls back to sequential mode
automatically and records that it did. The first production use is an ordinary complete v3 release through
the common queue and the existing `infra/ec2/deploy.sh` gate.

## 6. How the canonical runner keeps one complete signed pass

- **Order.** `gate-tests` and the initial production-role check run first. Builds and tests follow. Then both
  voice groups run concurrently, each validated independently with the existing checks against its own lane
  target and workspace. The final production-role check runs last, after both groups settle.
- **One verdict.** The release passes only if all 13 stages pass. A missing, failed, cancelled, timed-out or
  duplicated group, or incomplete workflows, reports or audio, blocks it.
- **Exact-commit binding.** The clean HEAD and tree are rechecked after both groups and before the final
  role check.
- **Signing.** The canonical runner signs one payload: commit, tree, v3 policy digest, `voiceMode`, and every
  stage's digests and timestamps. `verify.mjs`/`gate.mjs` reject a wrong order, stale proofs, a development
  policy or any missing stage.
- **Unchanged rules.** Focused checks, worker health and experiments never authorize deployment, and no
  evidence is combined across runs or commits.
