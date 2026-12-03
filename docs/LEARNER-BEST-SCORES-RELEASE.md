# Learner best scores and scored-attempt counts — 3 December 2026

Branch: `codex/learner-best-scores`. Base: GitHub main `a69a2a5`; production
application before this change is `ba7a64c` (the intervening commit is release
documentation only). No voice/recording/recognition follow-up branches are included.

## User experience and export

The existing learner feature-usage report has grouped feature headers with
Attempts and Best /10 columns. Prepare labels its count Journeys. Elevate and
Replay show the best score with a second line such as `3 scored`. Selecting a
score opens its date and coverage, e.g. `3 of 5 attempts scored`, for the same
selected report period. Dashboard and AI usage results share this presentation.
Zero is a legitimate score and displays `0.0`; missing valid assessments display
Not scored. No attempts displays a dash. Interviews has answer-level technical
feedback, not an overall numeric grade; Prepare journeys have no numeric score.
No interview or journey grade is invented.

The Excel By learner sheet has separate attempt, best-score and scored-attempt
columns for each feature. Elevate/Replay scores and scored counts are numeric
cells (e.g. 8.2 and 3), not one combined string. Numeric scores use one-decimal
formatting. Missing scores are text/empty cells, never a fabricated zero.
Unsupported Interview/Prepare score cells are explicitly labeled. Existing
filters, 500-row preview disclosure, complete export up to 10,000 learners and
explicit export overflow remain in place.

## Scoring and privacy

- Counts retain the prior saved-practice/journey definitions. Best scores count
  distinct completed, retained attempts, dated when the attempt started (Replay:
  when its saved session was created), using the organization's calendar.
- Each eligible assessment requires all five core communication dimensions to
  be finite numbers between 0 and 10. The existing weighted overall function is
  reused, including its low-skill adjustment and existing pace-evidence gate.
- Elevate reads stored scores with the same pace validation as its result API.
  Open sessions are unscored. Replay uses the canonical result reader and speaker
  eligibility checks, including confirmed/current speaker and transcript revisions,
  assessment revision, sufficient speech, valid pace evidence and completed
  processing. The legacy stored Replay `overallScore` is never used as a fallback.
- Reanalysis, selection changes and deletion are reflected on the next report;
  no historical maximum is cached. A tie uses the latest attempt date. Failed,
  pending, malformed and incomplete assessments are not scored.
- Counts and score batches use one repeatable-read snapshot; only report paths
  opt into a bounded 30-second database transaction. Other workspace transactions
  retain their existing defaults. Oversized exports fail before score scanning.
- The reader reuses the already-deployed current-manager read-only practice review
  permission. It selects stored score/evidence fields, validates them locally and
  returns only numeric summaries and dates. It restores manager-reader mode in a
  finally block. No new database grants, RLS policies, schema or migrations are
  introduced. Private Replay evidence stays inside the backend; no raw content is
  included in the report or workbook, and no transcripts, recordings, answers or
  assessment payloads are sent to the AI interpreter. The screen copy makes this
  distinction explicit. No score generation or provider call runs on report reads.

## Pre-release verification

- Dedicated PostgreSQL reporting database on port 55453; other validation stacks
  and production data remain separate.
- Reporting/API/XLSX and score eligibility: 26 checks passed. Covers 5 attempts /
  3 scored / best 8.2, Replay 3 scored / best 7.8, numeric Excel values, genuine
  zero, unavailable scores, stale selection, changed scores, deletion, open or
  processing attempts, date/product/learner filters and foreign/staff exclusions.
- A 501-scored-learner case verifies batching beyond 200, the 500-row preview and
  the highest score on the final exported row. Existing 10,000-row and overflow
  checks remain. Private content canaries do not appear in report/XLSX results;
  learner and revoked-manager requests are denied.
- Existing server suite: 654 passed; 333 optional/database checks skipped.
- Workspace browser-component checks: 47 passed, including numeric zero versus
  Not scored and unsupported Interview/Prepare scoring.
- Server build, web typecheck, production web build and changed-file lint pass.
- Six synthetic real-provider AI checks pass strict plan validation: mixed-feature
  attempts with best scores, Elevate-only best score, original usage request,
  three-product request, Prepare-only journeys and Progress Pulse skill scores.
- Real browser preview with fictional learners verifies the 8.2 / 3 scored cell,
  its 3-of-5 detail dialog, Replay 7.8, a genuine 0.0 and Not scored states.

Release uses a source/web/database backup, an API-only reload and web publishing.
Verify unchanged protected configuration hashes and voice-agent PID/restart count.
Production deployment and live verification are recorded after release below.

## Production release — 3 December 2026

- Deployed application revision `90e8e490f8d628addf84e6b142447687b802b4ff`
  at 20:09:48 IST from branch `codex/learner-best-scores`, fast-forwarded to main.
- Source, web and database backup:
  `/home/ubuntu/spashtai-backups/learner-best-scores-90e8e490-2026-12-03T14-38-04-509Z`.
- No pending migrations; 76 existing migrations applied. API online after reload
  (PID 4110886, restart count 217). Voice agent unchanged (PID 1891190,
  restart count 99). Protected runtime, migration and LiveKit files unchanged.
- Public API and Excel checks passed for all 376 current KLSVDIT learners.
  Excel includes 376 learner rows, separate numeric best scores/scored counts,
  and frozen learner identity columns. Seventeen learners have eligible Elevate
  scores in this period; none has an eligible Replay score.
- An actual reported Elevate best score matched the existing session result API.
  Product filters, dashboard score fields, learner access denial (403), public
  health and AI interpretation (`ready/feature_usage`) passed.
- Live browser verified grouped feature columns, score coverage and best-attempt
  date dialog. Screenshot: `/private/tmp/spasht-best-scores-live.jpg`.
- Live checks were read-only apart from normal content-free reporting audits;
  no learner records or saved reports were created or changed.
