# Learner feature usage — 3 December 2026

Branch: `codex/learner-feature-report`, based on production/main `ff9a1a8`.

## Report contract

Admin → Feature usage now leads with one row per current learner membership:
Learner | Elevate | Interviews | Replay | Prepare | Total uses | Last active.
Dashboard and AI Analytics use the same counts. Matching learners with no usage
are included with zeros and an empty last-active date. Staff and former members
are excluded; suspension does not erase saved usage. Dates use the organization's
calendar/time zone. Existing learner, product, period and custom-field filters apply.

Elevate, Interviews and Replay count existing saved practices, dated when started.
Discarded/deleted practices and telemetry/page views do not count. Prepare counts
existing saved journeys, dated when created, once per journey. Archived journeys
are still saved journeys. Deleting a journey removes it from these counts.
Prepare writes remain unavailable in organization workspaces; this report does
not enable them or count Personal journeys. The different counting units are
explained in the screen and Excel details sheet.

The UI shows the first 500 matching learners, ordered by total uses then stable
user ID. `totalLearners` and `learnersTruncated` disclose truncation. Excel includes
every matching learner up to 10,000 and explicitly fails above that cap, including
when excess learners have zero usage. Each feature has its own numeric Excel
column. Dashboard and AI usage results also offer Excel export; AI exports retain
the resolved date range and learner/product filters.

## AI interpretation

The prompt explicitly supports learner-wise counts for all four products,
distinguishes usage counts from Progress Pulse scores, and treats sample names in
an all-learners request as examples. Multiple products preserve all columns;
one requested product applies that filter. The sample response is valid JSON
with null defaults, rather than pipe-separated enum placeholders that the model
could copy as invalid values. All responses still pass the existing strict plan
validation and workspace membership checks. Saved feature-usage/learner-activity
reports pick up the enhanced result when rerun.

## Migration and release boundary

Apply `20261203090000_workspace_prepare_usage` before reloading the API. It adds
only a read-only function returning learner/day usage metadata for saved journeys.
The function rechecks current manager role, active organization/membership,
workspace binding and manager-reader mode, and limits the date range to 90 days.
It does not grant SELECT on journey titles, interview details, stages or answers,
or change any existing row policies. The migration is additive and compatible
with the previous API; it does not alter data/tables or require stopping voice.

This release changes reporting, export and AI interpretation only. It includes
none of the unmerged Stage 3F/Stage 5 recording/recognition changes. Preserve
production environment and LiveKit overlays, back up source/web/database, apply
only the expected additive migration, reload only `spashtai-api`, then publish web.
Verify voice agent PID/restart count and protected-file hashes are unchanged.

## Validation before release

- Fresh dedicated PostgreSQL container on port 55453, initialized through the
  frozen baseline and all subsequent migrations, including this new function.
- Reporting API/database/XLSX suite: 20 passed. Includes per-feature values,
  zero-use learners, filters/time zones, deleted records, staff exclusions,
  full 10,000-row exports/explicit overflow, role revocation and foreign workspace
  rejection. Direct restricted-role function calls cannot read another workspace
  or return counts to learners; raw learner journey content remains inaccessible.
- Existing server regression tests: 650 passed; 331 database/optional tests skipped.
- Web regression tests: 401 passed. One unrelated pre-existing server-rendered
  sign-in-options test fails; reproduced unchanged from `origin/main` in a separate
  baseline export. No authentication code is changed in this reporting release.
- Server build, web typecheck, web production build and changed-web-file lint pass.
- Four real Nova Pro interpretation checks pass strict plan validation: original
  KLSVDIT wording, previously rejected three-product wording, Prepare-only counts,
  and all communication skill scores. Real provider behavior is distinct from the
  mocked interpreter used by the database suite.
- Real browser preview on separate ports 4053/5395 shows fictional Neelesh counts
  5/4/3/3 and a zero-use learner. Excel byte/content checks are automated; the
  browser download event observer timed out and is not counted as a passed check.

## Production release and verification

Deployed application revision: `ba7a64c55e4d0427010af5114eedd75dfd4ca706`.
GitHub main was fast-forwarded from `ff9a1a8` with only this enhancement; the
separate reporting branch is retained. Production deployment completed on
3 December 2026 at 14:26 IST (08:56:24 UTC).

Private rollback backup on EC2:
`/home/ubuntu/spashtai-backups/learner-report-ba7a64c5-2026-12-03T08-54-38-461Z`.
It contains the source archive, previously served web, full custom-format
PostgreSQL dump, protected files/hashes and before/after process metadata.
The additive reporting-function migration applied successfully. Server/web builds
and web typecheck passed on EC2. Only `spashtai-api` reloaded (PID 4006410,
restart count 216); `spashtai-agent` retained PID 1891190 and restart count 99.
All five protected configuration/environment file hashes were unchanged.
Existing hashed web assets were retained and the new index published last.
Served index SHA-256: `a02d178bd36a4238bdcfd2f52a73e361dcf64784d1694d7d7f7569e5f7228dea`.

Checks through the public production API, using an in-memory short-lived token
bound to an existing active KLSVDIT Owner and its enabled sign-in method:

- All 367 current learners returned; 321 have zero usage in the default 30-day
  window at the time of verification. Four numeric counts and row totals agree.
- Actual Excel bytes parse successfully: 367 learner rows, all four feature
  columns, numeric counts/totals and `private, no-store` caching.
- Dashboard uses the four-feature learner report; Prepare-only filtering zeros
  the other product columns.
- Active learner access to the admin report returns HTTP 403.
- The original KLSVDIT wording returns `ready`, `feature_usage`, all products,
  and all learners through the public AI interpretation endpoint.
- Public API health returns `ok`.
- The live authenticated browser displays the new table and Excel button.

Initial smoke authentication used Google while KLSVDIT required its enabled
alternative method, and correctly returned 401. The verification token was
adjusted to the workspace's current policy; no authentication configuration or
credential was changed. Export smoke wrote only its normal content-free audit;
no report was saved/renamed, no account/membership was changed, and no production
learner workbook or token was copied to local evidence.

Local evidence: `/private/tmp/spasht-learner-report-deploy.log`,
`/private/tmp/spasht-learner-report-production-smoke.log` and
`/private/tmp/spasht-learner-feature-report-live.jpg`. The screenshot is private
and is not committed. The subsequent documentation commit changes no application
behavior and requires no service reload.
