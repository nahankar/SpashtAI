# Can Personal and organization voice groups run in parallel? (assessment, 2026-12-23)

**Status: design recommendation only. Concurrency is NOT enabled.** No runner, policy, gate or coordinator
behaviour was changed by this assessment, and no voice or paid provider session was started for it.

**Verdict:**

- **Unsafe on the current single-stack resources.**
- **Plausibly safe after the specified changes:** two fully separate application stacks, one canonical
  runner awaiting both, and policy v3. That still needs one bounded, owner-approved experiment before it is
  adopted.

## Sources inspected (read-only)

- The canonical runner, policy, matrix and gate in the release checkout `spashtai-goals-guardrail-release`
  (commit 6e76f00, policy v2), cross-checked with 7e6aaf8. The two checkouts are identical in all of these
  files:
  - `tools/release-regression/{run,policy,voice-matrix,gate,verify,production-role}.mjs`
  - `tools/voice-test-candidate/src/**`
- `.release-regression/private/stack.sh`: structure only.
- Completed-run `report.json` / `release-pass.json` metadata.
- Read-only `ps`, `lsof` and `docker ps`. No recordings, transcripts or secret values were read into this
  report.

## How the release currently runs (fact)

- **Strictly sequential.** `run.mjs` awaits each stage. The voice groups run in
  `for (const context of ['personal','organization'])` (`run.mjs:88`).
- **Fixed stage order** (`policy.mjs:5-6`):
  1. `production-role-permissions` first.
  2. Builds and tests.
  3. `voice-personal`, then `voice-organization`.
  4. `production-role-permissions-final` last. It must be within 120 s of `finishedAt` (`gate.mjs:82-86`).
- **Five required scenarios per group**, run one at a time (`voice-matrix.mjs:33-42`): confident, manual,
  hesitant, silence and elevate-learner. Each has a 25-minute timeout. The group has a 150-minute timeout.
- **What each group must produce:**
  - exactly 5 passed `workflow.json` files with distinct scenarios;
  - microphone and received WAV files for every report;
  - `validateVoice` for each scenario. It checks commit, clean tool, target and workspace, and exactly one
    verified web, API and agent built from the release root (`gate.mjs:40-67`).
- **Evidence and signing.** The whole evidence bundle is hashed into `evidenceDigest`. The payload binds
  commit, tree, policy digest and per-stage digests, and is Ed25519-signed. `verify.mjs` re-checks tree,
  policy, freshness (24 h) and the role proofs.
- **Order is not in the signature.** The signed payload has no per-stage timestamps, so stage order is
  guaranteed only by `run.mjs` running sequentially and by the 120-second rule on the final role check.

## Isolation findings

| Resource | Today | Fact or assumption |
| --- | --- | --- |
| Web / API / signal processes and ports | **Shared**: one of each per stack | Fact (`stack.sh`, one target/api/livekit in config) |
| Application database and fixtures | **Shared**: the API database is the fixture database | Fact |
| Global `interview_conversation` feature flag | **Shared and mutated.** The organization matrix sets `disabled:true` for manual-interview (`voice-matrix.mjs:33-35`). `conversationAccess` reads that single row for every user (`apps/server/src/interviews/practice/access.ts:58-62`). | Fact: **blocker** |
| LiveKit server, Redis, egress | **Shared**: one per stack | Fact |
| Agent worker | **Shared**: one `main.py dev` process with automatic dispatch and one idle process. The gate and preflight require exactly one agent per LiveKit. | Fact |
| Learner accounts and auth files | **Separate**: four accounts, personal and org × auto and manual | Fact |
| Workspace selection | Org uses `/w/<slug>` and a header; Personal uses no workspace. This is **logical** separation only. | Fact. Workspaces do not separate infrastructure. |
| Browser profile | **Separate**: a fresh headless Chromium context per scenario | Fact |
| Microphone and playback | **No OS device**: WebAudio virtual microphone, fake media flags, muted output, `say -o` written to a file | Fact |
| Candidate speech-to-text container (port 8011) and Ollama (port 11434) | **Shared host-wide**, also used by other checkouts | Fact. Behaviour under parallel load is unknown. |
| AWS Transcribe / Polly / Bedrock | **Same credentials** for both groups and other checkouts (compared by hash, never by value) | Fact. Quota headroom is unknown. |
| API rate limits | Disabled in development (`NODE_ENV=development`) | Fact |
| Org `concurrentVoice` workspace quota | Applies to the org group only | Fact |
| API and agent logs | **Shared files** per stack. Each scenario keeps a 256 KB tail from its start offset. | Fact. That parallel runs would interleave and truncate is inferred. |
| Recordings (`LOCAL_AUDIO_PATH`) | **Shared** per stack | Fact |
| Evidence and report directories | **Separate** per group (`runs/release-<commit>-<context>-<ms>`) | Fact |
| Cleanup | Per account (close unfinished sessions, room deletion by name). No global reset was found. | Fact, from a partial search |
| Host | 18 cores, 36 GiB, about 31 running containers from several other stacks | Measured snapshot |

### Why the current stack is unsafe for parallel groups

1. **Global flag.** While org manual-interview runs, any concurrent Personal automatic scenario is served in
   manual mode and fails its mode check. A separate database per group is the minimum fix.
2. **One agent process takes both rooms.** The second room waits for a cold process spawn under load. The
   agent code notes a 30-second initialisation timeout that was raised because of CPU load. The gate also
   assumes one agent per LiveKit.
3. **Shared log files** would mix lines and could truncate a scenario's own evidence tail.
4. **Host-wide speech-to-text, Ollama and AWS quotas** are unmeasured under concurrent load. The scenarios
   are timing-sensitive: candidate reply gaps are about 7–10 s, against an automatic-finish silence of about
   5 s and the hesitant and silence thresholds.

## Recommended design (not implemented)

1. **Two full stacks from the same clean checkout.** Each lane gets its own:
   - database, seeded with identical fixtures;
   - API, web and signal ports;
   - LiveKit, Redis and egress;
   - agent process;
   - log files and recordings directory.

   Give each lane its own speech-to-text container, or prove the shared one has capacity. Keep Ollama shared
   only if the experiment shows reply gaps stay within baseline.
2. **Config v3.** Make `voice.personal` and `voice.organization` each carry `target`, `api`, `livekit`,
   `apiLog`, `agentLog` and `fixtureDatabaseUrl`. Raising the policy version changes the policy digest, so old
   passes cannot be reused.
3. **Canonical runner** (`run.mjs` only; the coordinator is unchanged):
   1. Run `production-role-permissions` first, unchanged.
   2. Run builds and tests sequentially, unchanged.
   3. Start both `voice-matrix` processes, each in its own process group with its own 150-minute timeout.
   4. Wait with `Promise.allSettled`, so neither group is abandoned.
   5. Validate each group independently with the existing validators, against its own lane target and
      workspace. Any missing, failed, timed-out, duplicate or incomplete group fails the release and nothing
      is signed.
   6. Re-check the clean HEAD and tree after both groups finish.
   7. Run `production-role-permissions-final` after both, still within 120 s of `finishedAt`.
4. **Strengthen ordering.** Add `startedAt` and `finishedAt` to each stage in the signed payload. Have
   `gate.mjs` verify that the initial role check precedes voice and the final role check follows both groups.
5. **Coordinator stays out of attestation.** It still runs one heavy release job at a time. It must never
   split the groups into two queue jobs or combine two jobs' evidence. Only the canonical runner produces
   and signs one pass for one exact clean commit and tree under the current policy. `infra/ec2/deploy.sh` and
   its signed exact-commit gate are unchanged.

## Time-saving estimate (from completed passed runs)

| Run | Before voice | voice-personal | voice-organization | Total |
| --- | --- | --- | --- | --- |
| 6e76f00 (policy v2) | 3.6 min | 28.8 | 30.0 | 62.5 |
| 78d237c (policy v1) | 5.3 | 28.8 | 29.0 | 63.0 |
| bf1d055 (policy v1) | 4.9 | 28.1 | 28.0 | 61.0 |

Stage minutes are derived from stage-log modification times. The scenario sums come from `report.json`
`durationMs`.

- **Typical scenario times:** confident about 6 min, manual about 2, hesitant about 6, silence about 6, and
  Elevate 6.4–8.1. Interviews are bounded by the app's 5-minute practice timer.
- **Best case in parallel:** about 33–35 min instead of about 62, saving roughly **27–29 minutes (about 45 %)**
  per release.
- **Limitations:**
  - three samples, all sequential;
  - no contention modelled;
  - setting up the second stack is extra and happens outside the run;
  - any contention-induced failure costs a full rerun, about 62 min or more;
  - the queue still serialises whole releases, so throughput for several queued releases improves only by
    the same per-run saving.

## Bounded experiment needed before adoption (not launched; needs owner approval)

- **Scope:** one candidate commit on a development branch with the v3 runner behind a clearly named
  development policy. It is never used for deployment.
- **Runs:** two complete parallel release attempts, 10 voice scenarios each. Compare against the existing
  sequential baselines above.
- **Cost:** about 20 real voice scenarios of AWS Transcribe, Polly and Bedrock plus local Ollama, which is
  roughly the provider usage of two normal release runs. Wall clock is about 2 × 35 min plus stack setup.
  Hard caps: the existing 25-minute scenario timeout, the 150-minute group timeout, and no automatic retries.
- **Measure:**
  - outcome of every scenario;
  - candidate reply gap and evaluation latency against baseline;
  - AWS throttling or `AWS_ERROR_HTTP_STREAM_HAS_COMPLETED` occurrences;
  - agent dispatch latency;
  - host memory and CPU headroom;
  - whether each lane's logs contain only that lane's sessions.
- **Adopt only if** all 20 scenarios pass with no throttling and latencies stay within the baseline range.
  Otherwise keep the sequential runner.
