# Static fixture stacks with signed fixture-flag evidence (integration record, 2026-12-24)

Status: **implemented and verified with provider-free and disposable-database tests only.**
It has not been pushed, merged, release-validated, signed or deployed. No paid voice run was made for it.

## Base

- **Base commit.** `2c8bcb6dddea129cf4fe4e9d72ad8b3e03506fb3`, "Integrate Stage 5 recognition recovery and policy-3
  release gate onto main". This is the tip of Codex's local branch `codex/stage5-integration-64111de`.
- **Relationship to origin/main.**
  - It is a merge commit. Its first parent is current origin/main
    (`64111de3398607ec69cf0386f9aebe4c1561221b`) and its second is `df590e287f51f8807df2e8ed2cd45d8bf60d14bd`.
  - It is 2 commits ahead of origin/main and 0 behind, and it is not pushed.
- **Older Codex branches are not in it.** `codex/spashtai-stage5-release-candidate` (`efb0514`),
  `codex/spashtai-stage5-verifier-transition` (`d392482`) and `codex/spashtai-stage5-recognition-recovery`
  (`1497971`) are older and are not ancestors of the base.
- **Codex's branch and checkout were not modified.** This work is on a new branch from the existing local commit.
- **The base already provided:**
  - the two static stacks (policy v3 draft);
  - per-case observed-mode checks;
  - three preflights before any case;
  - removal of the flag-switching `voice-matrix.mjs` that origin/main still contains.

## Integration changes on top of the base

- **`policy.mjs` adds `fixtureFlag`.** It fixes the feature, the two observation phases and each stack's authoritative
  expectation:
  - primary: `hidden=false`, `disabled=false`, `SELECTED_USERS`;
  - organizationManual: `hidden=false`, `disabled=true`, `SELECTED_USERS`.

  The version stays 3, which is now the single coherent format. The digest changes from the draft's
  `7ca49b44…3efd` to `b50c0c18…7536`, so draft evidence, including blocked release `478dfe1e`, never verifies.
- **New `fixture-flags.mjs` performs read-only observation.** It records:
  - flag values;
  - `updatedAt` and `xmin` for the row;
  - a grant digest of (user, `xmin`);
  - legacy-ownership checks (records, owner locks and the advisory lock);
  - for the pre-sign observation, the stack's session binding.
- **`run.mjs` observes both stacks twice and adds `fixtureFlags` to the signed report.** The first observation comes
  before the voice matrix. The second comes after it, before the final production-role check and signing, so that
  check's 120-second freshness window is unchanged. The runner now needs `fixtureDatabaseUrl` per stack.
- **`gate.mjs` adds checks:**
  - every voice case must carry its app `sessionId`, `startedAt` and `endedAt`, all inside the run;
  - `validateFixtureFlags` requires exactly four observations, in order, at the expectation, unchanged per stack,
    bracketing every case, bound to each stack's sessions, with distinct databases;
  - the wrong-policy message names policy v3 and states that v2 and draft-v3 evidence are never accepted.
- **`voice.mjs` and `config.example.json`** accept `fixtureDatabaseUrl` per stack.
- **New `fixture-flag-status.mjs`** is the read-only operator and legacy-recovery status tool.
- **Tests:**
  - the synthetic evidence in the gate, voice and coordinator tests is now valid v3;
  - 27 new message-checked gate rejections;
  - 13 fixture-flag unit tests, including structural checks that no release tool writes a flag and that the
    production verifier files stay self-contained;
  - the opt-in disposable-Postgres test.
- **`tools/release-regression/README.md`** has new sections: fixture flags, write-detection limits, configuration,
  correction, legacy tooling and the disposable check.

The mandatory stages, the 24-hour freshness rule, exact clean commit/tree binding, Ed25519 signature checks, the
fixed trust key and `infra/ec2/deploy.sh` are unchanged. The production verifier was **not** upgraded.

## Design decisions

- **No test-time flag mutation.**
  - Each stack's flag is set at provisioning. The runner and candidate only read it.
  - Every required scenario, workspace and observed automatic/manual-mode assertion from the base is preserved
    (5 + 4 + 1 cases).
- **Expectation calibration.**
  - Both live Stage 5 stacks were read without writing: primary `f|t|f|SELECTED_USERS` and organizationManual
    `f|t|t|SELECTED_USERS`, each with one grant.
  - Both match the policy. `enabled` differs from what an older note described and is ignored by the app
    (`apps/server/src/interviews/practice/access.ts`), so it is recorded but not compared.
- **Write detection.** README, *What the write detection shows, and its limits*, gives the claim and its limits.
  - The claim is no committed write to the flag row between the two observations.
  - A grant added and removed in between is not detected; the test demonstrates this.
  - Other tables are not covered.
  - Snapshot equality alone is not treated as proof.
- **Legacy recovery.** Only read-only detection and a status tool were carried over.
  - `reconcile` and `resolve` were dropped. They automatically replay recorded originals, which a static stack must
    never do.
  - No record directory exists on this runner. Merged code never wrote records.
  - A record-less leftover has no recoverable original.
  - Detection stays because the never-merged recovery branch is published and could still be run.
  - Nothing guesses an original or changes a shared flag automatically. Corrections are manual, to the policy value.
- **Sequential execution only.** Nothing here enables or prepares parallel voice execution.

## Resources: idle footprint vs. peak demand

- **Idle, measured.** Stack B, after its focused run on 2026-12-23, totalled about 0.6 GB:
  - agent about 81 MB;
  - API about 150 MB;
  - web about 273 MB;
  - egress 28 MB, LiveKit 21 MB, Redis 12 MB, Postgres 50 MB.

  Stack A's agent was about 242 MB after use. At that time swap was 21.9 of 23.5 GB in use.
- **Peak, not measured per stack.** Active-session demand (browser, audio, agent recognition, candidate speech-to-text
  and the local response model) was not sampled. That needs a run of the voice matrix, which this task did not
  authorise.
  - The only host-level figure observed during a release is in `docs/PARALLEL-VOICE-ASSESSMENT.md`: 35 of 36 GiB used,
    0.2 GiB free, 54 containers.
- **Idle memory is not evidence that parallel execution is safe.** Execution stays sequential.
- **How to measure peak later.** During the next authorised sequential release, sample RSS per process (web, API,
  agent, browser, candidate speech-to-text, Ollama) and `docker stats` for each stack's containers every 5 s.
  Report peak and p95 per case type. Do this before any parallel design is reconsidered.

## Unresolved, separate blocker: Elevate learner non-completion

- **Blocked release.** Release `478dfe1e` at `2c8bcb6` stopped at `voice-personal-elevate-learner`: inconclusive,
  exit 3.
  - The only failed check was `natural_completion`: the candidate reached the 10-turn limit after 701 s, and the coach
    never announced a closing.
  - Coach latency was normal, and every earlier preflight and case passed.
- **Earlier occurrences.** The same signature occurred at `6e76f00`, and `max_duration` stops occurred on 2026-12-22.
  Passing runs take 4–8 turns.
- **Cause unknown.** The observed turn-limit stop does **not** establish the ultimate cause.
- **Not addressed here.** The flag design does not affect it. Completion checks were not weakened, limits were not
  extended, and no diagnostic run was made. It must be diagnosed separately before a complete release can pass.

## Remaining migration requirements

1. **Private release config.** Add `voice.primary.fixtureDatabaseUrl` and `voice.organizationManual.fixtureDatabaseUrl`,
   each a loopback URL to that stack's own database. Ideally use a read-only role with `SELECT` on
   `PlatformFeatureFlag`, `UserFeatureGrant` and `Session`.
2. **Stack provisioning.** The provisioning script must set each stack's flag to the policy value and must not run during
   a release. The current Stage 5 stacks already match.
3. **Pre-run check.** Run `fixture-flag-status.mjs --config PRIVATE` before a release. It must exit 0.
4. **Fresh complete release.** Run the complete mandatory suite at the exact commit to be deployed, through the common
   queue. Every earlier certificate is rejected, including the 6e76f00 pass and any v3 draft evidence.
5. **Production verifier upgrade (v2 → v3).** Do this only after that pass, through the README procedure: extract the
   four verifier files from the exact commit, verify, then use the canonical `deploy.sh`.
   - It has **not** been done, and no production change was made.
   - Codex's `codex/spashtai-stage5-verifier-transition` bridge is relevant input for that step but is not merged here.
