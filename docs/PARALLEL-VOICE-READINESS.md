# Parallel Personal/organization voice testing: readiness, required changes and experiment plan (2026-12-23)

**Status: not enabled. Not ready to run.** This document defines a safe path and a bounded experiment for
owner approval. Nothing here changes the runner's behaviour. The releases remain sequential, and no stack was
retired, no paid resource provisioned and no experiment launched. It supersedes the unmerged proposal on
`claude/parallel-voice-proposal`. Background evidence is in
[PARALLEL-VOICE-ASSESSMENT.md](PARALLEL-VOICE-ASSESSMENT.md).

## 1. Principle: one authority, one job, one signature

Both groups run under **one canonical runner process on one host**. It is one coordinator job, signed once,
for one exact clean commit and tree. Evidence from another machine is **not** trusted implicitly. If a
dedicated runner is used, it is one machine running both lanes, not two machines whose evidence is combined.
Two machines would need a separate attestation design and its own approval.

## 2. Isolation: current state and requirement (verified in source, `main` 64111de plus this branch)

| Resource | Today (one stack for both groups) | Required per lane | Status |
| --- | --- | --- | --- |
| Fixture/app database and `interview_conversation` | One `voice.fixtureDatabaseUrl`. The flag is one global row that both groups' access checks read (`access.ts:59-62`) | Its own database, with its own flag row and baseline | Config change needed. **Recovery is ready:** records are bound to host, port, database and workspace, and ownership is a Postgres advisory lock in that database, so separate lane databases get separate records and locks automatically, while two lanes misconfigured onto one database are refused (tested). Each lane's v3 fixture-flag observations become per-lane signed evidence in v4 |
| Flag recovery after termination | Fixed on this branch: durable records, reconciliation, pre-sign check | Per-lane reconcile and settle check before the voice phase, before each organization pass, and before signing | Implemented for one lane; extend to N lanes |
| Web, API, LiveKit (+Redis, egress), agent | One `target`, `api` and `livekit`. One agent (`num_idle_processes=1`) per LiveKit, automatic dispatch | Its own ports and processes per lane. One agent per lane's LiveKit, so capacity is one session per lane, as in sequential mode | Config and stack change needed |
| API recordings (`LOCAL_AUDIO_PATH`) | Per API process | Per lane, as a consequence of separate API processes | Follows from the stack split |
| API and agent logs | One `apiLog`/`agentLog` | Per lane, so the scenario log tails cannot interleave | Config change needed |
| Authentication | Separate Personal and organization auth files already | Unchanged | Ready |
| Browser and audio capture | Fresh headless Chromium per scenario; WebAudio virtual mic; candidate speech synthesized to files by macOS `say` | Unchanged; two browsers at once | Plausible. Concurrent `say -o` is **unmeasured** |
| Evidence | `runs/release-<commit>-<context>-<ms>` per group | Unchanged | Ready |
| Candidate STT (`VTC_STT_BASE_URL`, container on 8011), candidate model (Ollama `gemma4:12b`, 11434), TTS | Host-wide. **No concurrency cap in the tool** | A per-lane STT container, or a measured cap. Ollama capped at 2 in-flight requests, with queue time measured | Needs an explicit limit and measurement |
| Application providers (AWS Transcribe, Polly, Bedrock) | The same credentials for every lane and checkout | A bounded rate of 2 concurrent sessions; throttling counted as a failure | Quota headroom **unverified** |
| Coordinator | One heavy job at a time | Unchanged: the parallel release is one job | Ready |

## 3. Local feasibility

| Measured | During a voice release (14:39Z) | Without one (16:02Z) |
| --- | --- | --- |
| Swap used | 27.6 of 28.0 GiB | 19.3 of 20.0 GiB |
| Swap activity | about 58 MB/s in and 60 MB/s out | about 0.5 MB/s in |
| Free memory / `memory_pressure` free | 155 MB / 27 % | 228 MB / 50 % |
| Running containers | 50 | 48 |
| Ollama resident | 8.1 GB | — |

One extra lane needs about **3–4 GiB at peak**: web, API, agent with a job process, Chromium, the database,
LiveKit and a dedicated STT container. This is an estimate, because RSS undercounts under swap.

**Not ready.** Swap is nearly full and thrashes during a single release. Most resident stacks belong to other
sessions; ownership was mapped read-only, and none may be retired without their owners' confirmation.

## 4. Required runner and configuration changes (policy v4; none implemented here. v3 is the fixture-flag evidence policy)

1. **Lane config.** `voice.lanes.personal` and `voice.lanes.organization`, each with:
   - `target`, `api`, `livekit`;
   - `apiLog`, `agentLog`;
   - `fixtureDatabaseUrl`, `fixtureFlagBaseline` and the recordings path.

   The runner refuses lanes that share a database, port, LiveKit, log or recordings path. It also refuses
   lanes whose stacks it cannot verify as built from the release root (`validateVoice` per lane target).
2. **Mode and timestamps.** The signed payload gains `voiceMode` (`sequential` | `parallel`) and per-stage
   `startedAt`/`finishedAt`. This is a new policy version, so the digest changes. `gate.mjs` rejects v3 evidence
   for v4 commits explicitly ("incompatible policy version"), never by silent pass. It checks:
   - the initial production-role check finished before either voice stage started;
   - the final check started after both voice stages finished;
   - the final check is still within 120 s of `finishedAt`.

   All 13 stages and 10 scenarios stay mandatory.
3. **Ordering:**
   - `gate-tests`, then the initial role check, then builds and tests (unchanged);
   - per-lane flag reconcile and settle checks;
   - both voice stages concurrently;
   - per-lane flag settle checks;
   - the final role check;
   - signing.
4. **Failure cancellation and cleanup:**
   - Each lane's matrix is a detached process group whose pgid the runner recorded. On the first failure, the
     runner sends `SIGTERM` to the **sibling's own group only**, never by name or pattern, so it can never
     touch another run. It escalates to `SIGKILL` after 10 s.
   - The sibling restores its lane's flag through the signal fast path; the tests on this branch show it
     restores within the window.
   - The runner then waits for both lanes to exit, and runs per-lane reconciliation and the settle check. A
     lane left unresolved keeps its record, and the blocked report names the operator command.
   - Nothing is retried and nothing is signed.
   - Flag locks are per target, so a cancelled lane cannot restore or overwrite another lane's or another
     run's state.
5. **Admission gate.** Before the voice phase, sample memory for 30 s. Run sequentially, and record that it
   did, unless all of these hold:
   - swap used ≤ 50 %;
   - swap in plus out ≤ 1 MB/s;
   - `memory_pressure` free ≥ 35 %;
   - both lanes' STT and agent are healthy.

   Keep sampling every 10 s into private evidence.
6. **Capacity limits:**
   - Ollama is limited to 2 in-flight requests (`OLLAMA_NUM_PARALLEL=2`, owner-configured).
   - One STT container per lane.
   - One concurrent session per lane, enforced by the single agent.
   - Provider throttling fails the scenario. It is never retried.

## 5. Bounded experiment (for approval; not launched)

**Prerequisites. None is met today, except item 1 once it is merged.**

1. This branch's flag recovery is merged, and existing private configs gain `voice.fixtureFlagBaseline`.
2. The section 4 changes are implemented on a development branch under a development policy that `verify.mjs`
   always rejects for deployment. Synthetic tests pass through the common queue, including a stub-lane
   cancellation drill.
3. A host meets the admission thresholds for 10 minutes. On this Mac that requires owner-confirmed retirement
   of idle stacks; alternatively, one dedicated Mac running both lanes.
4. Two complete lanes are built from the same clean commit and preflighted, each with its own STT container.
5. No other heavy job is queued. The experiment is submitted as one job.
6. The owner explicitly approves the spend and the time window.

**Resource requirements:**

- About 3–4 GiB more than one lane, plus swap headroom.
- About 0.7 GiB for the second STT container.
- No new paid infrastructure on this Mac.

**Scenario count and phases (stop at the first failure; no retries):**

| Phase | Content | Real scenarios |
| --- | --- | --- |
| P0 | Synthetic only: two stub lanes. Covers cancellation, flag restore after the sibling is cancelled, and refusal of overlapping configuration | 0 |
| P1 | `manual-interview` and `confident-interview` in both lanes at once | 4 |
| P2 | Cancellation drill on real lanes. Start both groups and send `SIGTERM` to one lane mid-scenario. Verify that the other lane is cancelled, both flags are restored and verified, no record remains, and nothing is signed | ≤ 2 partial |
| P3 | One complete parallel development-policy release | 10 |
| P4 | A second complete run, for stability | 10 |

At most **26 real scenarios**. If P1 fails, the plan stops at about 4.

**Cost assumptions (UNVERIFIED).** About 5 minutes per scenario of AWS Transcribe streaming, plus a few
thousand Polly characters and a little Bedrock Nova Lite. That is roughly $0.15–0.30 per scenario, or **under
about $10** in total. These are remembered list prices, not checked against current pricing or this account's
billing. Confirm them before approval. Local STT, Ollama and TTS add no provider cost.

**Baselines (sequential, measured):**

| Measure | Value |
| --- | --- |
| Personal group | 27.5–30.5 min |
| Organization group | 27.9–30.0 min |
| Non-voice stages | 3.5–5.4 min |
| Release total | 61–63 min |
| Confident scenario | 5.6–6.4 min |
| Manual scenario | 1.8–2.3 min |
| Hesitant and silence scenarios | 5.6–6.3 min |
| Elevate scenario | 5.7–8.3 min |

**Measurements:**

- Per-stage timestamps and per-scenario `durationMs`.
- Candidate reply gap (p50/p95), agent dispatch latency, first agent audio, evaluation latency.
- Swap rate, `memory_pressure`, CPU and Docker memory every 10 s.
- Ollama queue time and STT latency.
- Provider throttling and stream errors.

**Success criteria (all required):**

- Every scenario passes at the first attempt.
- No throttling.
- p95 reply gap and dispatch latency within the sequential baseline plus 1 s.
- Swap rate ≤ 5 MB/s throughout.
- **Isolation verified:** each lane's API and agent logs, recordings and evidence contain only that lane's
  rooms and sessions.
- **Restored state verified:** after every phase, and after the P2 cancellation, each lane's flag equals its
  baseline. No recovery record or lock remains, and the pre-sign check passes for both lanes.
- The release is at least 15 minutes shorter than sequential.

**Rollback.** Parallel mode is opt-in per run, and sequential stays the default. Rollback means running
sequentially (or reverting the development branch). No stack, database, flag or shared service is changed by
rolling back. A lane left with a recovery record is resolved with `voice-matrix.mjs --recovery` before any
further run.

## 6. Blockers, in order

1. Merge the flag-recovery fix and add `voice.fixtureFlagBaseline` to the private configs.
2. Implement the lane config, runner concurrency, policy v4 and the admission gate, with synthetic tests.
3. Free headroom on this Mac (owner decision about other sessions' stacks), or provide one dedicated Mac.
4. Capacity limits for Ollama and STT, and a provider quota check.
5. Owner approval of the experiment and its spend.
