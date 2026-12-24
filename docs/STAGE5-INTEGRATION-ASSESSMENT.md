# Stage 5 integration assessment (against deployed 6e76f00)

Status: **candidate for independent review. Not release-validated, not signed, not deployed.**
Base: production `6e76f001af2fd0db840cc8dfc07d85e4ac525dcd` (already passed the complete mandatory suite and deployed;
that release is not re-run). Source of the retained Stage 5 work: unvalidated `efb0514`, common ancestor `86921a0`.
This document is a scope record, not a readiness claim, and does not import the old Stage 5 historical record.

## Retained from Stage 5 (integrated onto 6e76f00)

- **Recognition recovery and supervision for Elevate.** `elevate_recognition.py` and the shared
  `recognition_supervisor.py` (Interview's supervisor moved out of `interview_audio.py`, which re-exports its public
  names), replay-boundary integrity, and unresolved-tail protection when finishing. `main.py` was three-way
  integrated from the recognition-only delta `86921a0..033a858`; production sanitization is unchanged. **Correction
  (2026-12-24 review):** provider-error handling did change for Elevate. Supervision marks recognizer errors
  recoverable, so a lasting failure no longer closed the session or told the learner. Branch
  `claude/static-stack-flag-evidence` restores a bounded `SPEECH_INPUT_UNAVAILABLE` notice
  (`elevate_recognition.py`). Later dev recovery-hook fixes in the supervisor are included.
- **Candidate-tool hardening** (`tools/voice-test-candidate`): explicit API binding, chunk/playback failure
  propagation, bounded cancellation and cleanup, untracked-source provenance, scoped recovery probes, resumed-transcript
  coverage, strict candidate JSON decisions with one bounded format repair, `--fail-fast`. No automatic voice-case retry.
  Production's `gitInfo(cwd)`, 12-minute manual/Elevate default and cancelled-read classification are kept
  (`cancelledLocalRead` now delegates to `isCancelledRead` and additionally requires a local app origin).
- **Fixed two-stack voice matrix** (policy version 3, `voice.mjs`): primary Personal 5, primary organization 4
  (confident/hesitant/silence + Elevate), separate `organizationManual` flag-OFF stack with manual Interview 1; three
  preflights before any voice case; per-case validation and fail-fast; no flag mutation by the runner or candidate.

## Combined with production gate protections (kept intact)

Random-nonce production-role Bedrock checks **before the builds and after the voice matrix**, signed evidence validation
and freshness, full-SHA/tree binding, the fixed trusted key and an unchanged `infra/ec2/deploy.sh`/`verify.mjs`.
`policy.productionRole` is retained. The policy change has a new version (3) and digest, so **old certificates, including
the 6e76f00 pass, cannot attest it** and a fresh complete pass is required. `voice-matrix.mjs` (which switched the global
conversation flag) and its fixture test were removed because it depended on the retired single-stack policy and was an
unsafe alternate path. The test-coordinator's process detector still recognizes that filename so older runs elsewhere are
still seen.

## Already live in 6e76f00 (not re-imported)

Goals (OFF), Personal-access recovery, provider-error visibility, production-role Bedrock checks, finite Elevate
prompt/sanitization fixes, organization Coach readiness, shared test queue.

## Deliberately deferred / excluded

Experimental `clarity_exercise.py`/controller and tests; optional conversation-metadata endpoint and server tests;
`elevate-completion.ts` and its check (the Elevate adapter's `verifyClarityCompletion` call/import were removed;
generic saved-transcript coverage and local recovery checks stay); old server fixture/settings replacements; redundant Coach
Home wrapper fix; old Stage 5 verifier bridge and transition docs; all Stage 4/Stage 6 code, schemas, migrations,
activation, repair and analytics/privacy work. No `apps/server`, `apps/web`, `infra/` or lockfile changes.

## Remaining gates (none satisfied by this candidate)

1. Complete mandatory suite on this exact commit via the common queue, including paid real voice on both stacks.
2. Signed exact-commit/tree pass for policy version 3 and `infra/ec2/deploy.sh`.
3. One-time administrator advance of the installed verifier from policy 2 to 3 (see release-regression README).
4. Unvalidated here: real browser/audio voice, Linux/EC2 behavior, live provider recognition recovery and production-role
   probes; independent code review of the Elevate recognition integration in `main.py`.
