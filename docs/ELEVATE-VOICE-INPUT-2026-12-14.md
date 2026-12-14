# Elevate voice input incident — 14 December 2026

## Root cause

Session `session_1797230343912_3o4hs5ncs` published an unmuted microphone
track and received the coach greeting, but no learner transcript. At 06:44:13 UTC
its Transcribe stream closed with `403 UnrecognizedClientException`.

The running PM2 voice process inherited empty `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` values. These were present in `/proc/<pid>/environ`
even though PM2's JSON metadata appeared empty and the current agent `.env`
omitted both. The Smithy EnvironmentCredentialsResolver in the pinned runtime
accepts empty strings (checks for None), so it signed with empty credentials
instead of falling through to the EC2 instance role. Botocore ignores those
empty values, explaining why Polly greetings and an STS check still worked.

A bounded standalone probe on the production host, using fictional synthesized
speech, reproduced no transcript with the empty values (25-second diagnostic
timeout). With only those empty overrides removed, the same installed STT
returned the complete final transcript in 7.3 seconds. No learner room was opened
by this probe. Normal role resolution remains refreshable; no keys were copied,
cached or written to configuration.

## Change

The voice entrypoint removes blank or whitespace-only credential variables after
loading configuration and before importing/starting the AWS runtime. Nonblank
credentials remain unchanged. The EC2 agent template now omits empty credential
placeholders and documents instance-role use. No frontend, API contract, speech
model, noise processing, endpointing or microphone controls changed.

The shared-runtime regression exposed a second, existing Interview problem:
after three successfully saved answers, Transcribe raised a streaming
`BadRequestException` signature error. LiveKit 1.5.8 notified AgentSession that
the provider error was fatal before Interview's existing bounded replay
supervisor could replace the failed stream. The session closed and the fourth
answer remained incomplete. Failed evidence is retained at
`tools/voice-test-candidate/runs/workflow-2026-12-14T07-30-44-836Z/20261214-073049-1cd070/`
in the separate test-tool checkout.

The release also adapts only the provider-error handoff from unreleased Stage 5
commit `aac15c8`, in `supervised_stt.py`, invoked only by Interview's already
supervised recognizer. Its original stream exception still reaches the existing
supervisor, which replays bounded uncommitted audio and reports persistent
failure unavailable. Other session/provider fatal-error policy stays unchanged.
No other Stage 5 code or flags are included.

## Validation

- 267 agent tests passed, including the actual installed Smithy resolver,
  preservation of nonblank temporary credentials, and the actual SDK session
  policy for supervised versus unsupervised provider errors.
- Isolated local stack: web :5173, API :4000, LiveKit :7960, signal :4011,
  dedicated cloned/migrated database `spashtai_elevate_fix`; one agent worker.
- Initial Elevate learner at `baae7af`: passed 15/15 checks; six spoken replies
  saved (97% content-word recall), recording audio/playback, metrics, history and
  asynchronous processing complete. Evidence in the original tool checkout:
  `tools/voice-test-candidate/runs/workflow-2026-12-14T06-57-33-631Z/20261214-065738-67a53d/`.
- After the Interview handoff fix (`2a2d861`), silence-interview passed 18/18,
  including a 20-second silent start, saved answers, feedback and recording.
  Evidence in the separate tool checkout:
  `tools/voice-test-candidate/runs/workflow-2026-12-14T07-52-49-318Z/20261214-075253-e78c55/`.
- Test tool `53bec21` explicitly selects Automation Testing / 0–2 years through
  the UI, matching coverage preflight, instead of assuming a preselected track.
  Tool typecheck and 76 tests passed; it is on a separate branch and not deployed.
- Failed/blocked evidence is retained: initial tool lacked explicit selection;
  a shared test speech service became unavailable; a repeat Elevate conversation
  exceeded its eight-minute bound (inconclusive). Final runs use dedicated local
  recognition :8011 and built-in macOS candidate speech, with a bounded
  twelve-minute allowance for Elevate to complete naturally. Required checks
  and scenario behavior have not been weakened.
- Final clean workflow: passed. Confident Interview passed 18/18 (six spoken
  answers saved); Elevate learner passed 15/15 (nine spoken replies saved,
  98% content-word recall, saved recording/playback, metrics/history and final
  processing settled). Natural completion; no timeout or required-check waiver.
  App source is verified at `3e5b871` (application files identical to `2a2d861`);
  tool `53bec21`. Evidence in the separate tool checkout:
  `tools/voice-test-candidate/runs/workflow-2026-12-14T08-29-40-639Z/`
  (`20261214-082946-51e1ea` and `20261214-083546-382d57`).
- Seven targeted credential, backend and SDK session-policy tests passed on the
  production host's actual Python 3.14 / pinned voice runtime before deployment,
  from an isolated temporary directory. Running services were untouched by that
  check.
- Production deployed `4bec140e574c9be1d997dcae6aeb236a3e295906` on
  14 December 2026 at 14:22:19 IST. Backup:
  `/home/ubuntu/spashtai-backups/elevate-input-4bec140e-20261214T085144Z`.
  No active learner calls were present at the guarded restart. Voice worker
  PID 444894 / restart 100 registered at 14:22:25 IST; its child processes
  444935 and 444936 had no blank AWS credential variables. API PID 808061 /
  restart 220 remained unchanged and public `/health` returned `status: ok`.
  Protected environment and LiveKit configuration hashes were unchanged.
- Post-deployment host smoke: the deployed bootstrap removed deliberately empty
  credential overrides, resolved the existing instance role and returned the
  complete fictional diagnostic transcript in 5.89 seconds (exit 0). No learner
  room or history record was created. The pinned AWS plugin emitted stream
  cancellation/future warnings during standalone probe cleanup after the final
  transcript; these are retained in the private smoke log and are not claimed
  fixed by the credential change.

Physical microphones/speakers, room acoustics and subjective coaching quality are
outside the candidate's coverage. Production voice testing must be explicitly
authorized separately; local browser speech and the host's standalone AWS probe
are distinct evidence, neither claimed as a production learner-room test.

## Separate observations

Production Egress recording requests returned 503 (no responding recording worker).
That path continues independently and did not cause Transcribe's authentication
failure. The browser diagnostic-log 403 is also separate from this STT failure.
Neither is claimed fixed by this release.
