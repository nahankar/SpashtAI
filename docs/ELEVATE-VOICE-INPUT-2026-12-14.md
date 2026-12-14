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

## Validation

- 265 agent tests passed, including a regression using the actual installed
  Smithy environment resolver and preservation of nonblank temporary credentials.
- Isolated local stack: web :5173, API :4000, LiveKit :7960, signal :4011,
  dedicated cloned/migrated database `spashtai_elevate_fix`; one agent worker.
- Real browser voice scenarios and production deployment: pending.

## Separate observations

Production Egress recording requests returned 503 (no responding recording worker).
That path continues independently and did not cause Transcribe's authentication
failure. The browser diagnostic-log 403 is also separate from this STT failure.
Neither is claimed fixed by this release.
