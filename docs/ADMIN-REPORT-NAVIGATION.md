# Admin reporting follow-up

## Contract

- Dashboard practice totals and daily activity count the same current workspace
  learners and retained records as Feature usage. Active members includes staff
  and learners. Seats and daily/concurrent capacity remain organization-wide.
- Evaluations today means Interview model evaluation budget units reserved today
  in the organization timezone, including retries. It is not all product scores.
- Voice sessions now means recently open voice segments counted by the existing
  quota function, not verified LiveKit participants. No voice quota behavior changes.
- GET `/api/workspaces/current/admin/practice-attempts` requires an active manager,
  `learner` membership and `product`; supports the report's from/to/days/field
  filters plus an opaque `after` ID cursor and `best=true` for Elevate/Replay.
  Returns at most 50 metadata rows, nextCursor, range and bestAttemptId. Each row
  exposes only id, name, day, status and numeric overall score or null. No answers,
  transcript, recordings or stored analysis JSON. Existing product result views
  recheck manager/workspace permissions when opened.
- Best links resolve the exact highest valid assessment from the same reporting
  period and eligibility rules; ties use latest day then stable ID.
- Progress Pulse retains average/samples, adds distinct source+session count and
  highest/lowest skill averages per learner. A single skill filter shows that
  skill in both columns. These are skill averages, not overall session scores.
  The chart uses the stored 0–10 scale. Samples means individual skill scores.
- Learner search lives in the dropdown, searches server-side by name/email,
  retains the selected label and includes only LEARNER memberships in reports.

## Audit, 4 December 2026

Read-only public API and independent database comparison at 09:53 IST:
27 Elevate and 27 Interview practices, 0 Replay and Prepare, 46 distinct learners.
All dashboard/daily/Feature usage totals agree. 383 active members (screenshot
had 382; membership increased). Today's Interview evaluation budget and reserved
voice slots were both zero. Progress Pulse had 106 skill scores from 20 distinct
source sessions across 16 learners; its sample counts are not attempt counts.

Postman CLI 1.74 lacks `status`; `whoami` reports signed out. Organization-wide
Context Graph discovery is unavailable. `init` refuses the existing source-owned
postman directory; preserve it. Reuse local OpenAPI and saved database/API tests.

## Verification before release

- 27 reporting/database/XLSX and score checks passed, including metadata for all
  four products, exact best-attempt selection after a changed Replay assessment,
  50-row pagination, foreign learner denial, learner access denial and field filters.
- 10,000-learner preview/export boundaries passed. Materialized learner membership
  avoids repeated access checks in large Progress Pulse queries. Skill summaries
  use a map rather than rescanning every learner's skill rows.
- Server regression: 654 passed; 334 optional/database cases skipped.
- Workspace UI checks: 48 passed. Server build, web build, web typecheck and
  changed-file lint passed.
- Real local browser: server-side dropdown search by name and email, selection
  label retention, five-attempt list, exact 8.2 best attempt, existing result URL,
  and Progress Pulse's two sessions / six skill scores / strongest and focus skills.
- No schema, voice conversation, quota enforcement or agent changes.

## Production release and live verification

- Deployed `6f2cde0387c6b08737c344c49c0628adf5263e34` on 4 December
  2026 at 10:23:07 IST. API online after reload (PID 175990, restart count 218).
- Backup: `/home/ubuntu/spashtai-backups/admin-report-navigation-6f2cde03-2026-12-04T04-51-26-084Z`.
  Source, web and database backups completed. No pending migrations; 76 existing
  migrations applied. Protected configuration hashes unchanged. Voice agent
  unchanged (PID 1891190, restart count 99).
- Public API and independent database audit after release still agree: 383 active
  members, 46 active learners, 27 Elevate and 27 Interview saved practices,
  0 Replay/Prepare, 0 Interview evaluation budget units today and 0 reserved slots.
- Live metadata lists agree with feature counts; best-attempt link matches its
  existing original result API score. Interview attempt links return no invented
  overall score. Pulse Excel has separate numeric session and skill-score counts.
  Learner-only dropdown search returns the intended membership.
- Real production browser verified both searchable dropdowns; a best-score link
  opened the matching existing learner's playback page. Pratiksha's row displays
  2 scored sessions, 11 skill scores, average 8.2, strongest Confidence 10.0 and
  focus Engagement 5.5. The chart displays the 0–10 scale.
- Screenshots: `/private/tmp/spasht-admin-session-link-live.jpg` and
  `/private/tmp/spasht-progress-pulse-details-live.jpg`.
- Validation scripts and output remain local under `/private/tmp/spasht-admin-nav-*`;
  production checks changed no learner records, saved reports or configuration.
  The Excel download produces its normal content-free export audit.

## Usability follow-up contract

Scored-session drill-down uses GET `/api/workspaces/current/admin/progress-pulse/sessions`.
It requires an active workspace Owner/Admin and a current learner membership. Date,
product, skill and custom-field filters exactly match Progress Pulse; dates select
rating recording days, not practice start days. Distinct source/session pairs are
paged 50 at a time with an opaque cursor. Each row returns only source, id, name,
last rating day, status, average selected skill score, skill-score count and whether
the source session remains available. Missing/deleted source records stay visible
as unavailable, preserving the report count without linking to inaccessible data.
No transcripts, answers, recordings or model payloads are returned. Review links
use existing product routes and permissions. No quota or scoring changes.

The user requested removing rating-count metrics. The learner table and its Excel
sheet therefore replace the raw count with Improvement. The API retains existing
samples fields for compatibility. Improvement is the latest minus first session's
mean over their shared skills, separately for Elevate and Replay, within the report's
rating-recorded dates. It is an absolute change out of 10, not a percentage or a
weighted overall score. A single session shows Needs 2 scored sessions; two with no
shared skills show No shared skills. Equal recording timestamps use stable session
ID order. Positive, negative and genuine zero changes remain numeric in Excel.

Follow-up verification: 24 database/report/XLSX cases, 654 server regression checks
and 48 workspace UI checks passed; 335 optional/database checks skipped in the
unconfigured server suite. Both builds, web typecheck and changed-file lint pass.
The dedicated cases cover product separation, shared-skill comparisons, decline,
one-session/no-shared-skill states, metadata-only responses, date and skill filters,
missing source records, cross-tenant/learner denial and 50-row cursor pagination.
Browser verified all four practice cards and all available skill cards in a single
desktop row, the label above the learner control, visible View buttons, Open session
buttons and the Progress Pulse scored-session list. Smaller screens scroll the
single-row card strips horizontally instead of squeezing cards or wrapping them.

## Usability production verification — 4 December 2026

- Deployed application revision `b29682455d1d42f79eb0d8891155792f7d55bd38`
  at 15:06:13 IST. Backup:
  `/home/ubuntu/spashtai-backups/admin-report-usability-b2968245-2026-12-04T09-34-31-834Z`.
- Source, web and database backups succeeded; no pending migrations (76 existing).
  API online after reload, PID 262248 / restart count 219. Voice agent remained
  PID 1891190 / restart count 99. Protected configuration hashes unchanged.
- Live API checks at 15:12 IST independently recomputed Improvement from persisted
  first/latest shared-skill ratings for every returned learner. All values matched.
  All 21 distinct scored sessions across 17 learners matched their drill-down
  lists. Metadata-only response fields and numeric improvement Excel cells passed.
  Existing best-score, Interview navigation and learner-search checks still pass.
- Live browser verified View buttons, bordered Open session buttons with an
  external-link icon, the learner label above its field, all four practice cards
  sharing one row and all six available skill cards sharing one row. Progress
  Pulse's session button displays the matching two original sessions.
- Screenshots: `/private/tmp/spasht-usability-feature-live.jpg` and
  `/private/tmp/spasht-usability-pulse-live.jpg`.
- Read-only production checks changed no learner records or configuration. The
  Excel request creates its normal content-free export audit. At this check the
  workspace had 387 active members; new registrations are independent of release.

## Branch and Semester export contract — 5 December 2026

Both Feature usage and Progress Pulse Excel downloads add Branch and Semester
immediately after Role on By learner. Values come from the exported learner's
current WorkspaceMember.enrollmentResponses in the same organization, matched to
configured Branch and current Semester/Semister fields. Empty, unavailable or
unconfigured answers remain blank. No other enrollment answers are exported.
Headers, filters and five learner identity columns remain frozen; existing metric
columns retain their numeric types and score formats. Aggregate sheets, report
filters, counts and scores remain unchanged. This is an export-only lookup; report
JSON and AI inputs do not gain personal profile fields. Current profile details
are used at export time, rather than inferred historical semester values.

Branch/Semester verification: all 25 reporting/database/XLSX cases and 654 server
regression checks passed (336 optional/database cases skipped in the unconfigured
suite). Server build passes. Cases cover the two reports, configured opaque field
IDs, Current Semister precedence over a historical Semester field, unanswered
values, zero-use learners, current profile changes, formula-like text, privacy,
filtered exports and enrollment lookup beyond 500 learners. Existing export cap,
score numeric types and zero-score checks still pass.
KLSVDIT's configured source labels were confirmed over read-only production access
as Branch and Current Semister. No enrollment or learner records are modified.

## Branch/Semester production release — 5 December 2026

- Deployed `dcdacf79744a9d28f16f661aeb332a7b60f39f8f` at 21:04:08 IST.
  Backup: `/home/ubuntu/spashtai-backups/learner-export-enrollment-dcdacf79-2026-12-05T15-32-24-704Z`.
  Source, web and database backups succeeded. No pending migrations (76 existing).
- API healthy after reload (PID 808061, restart count 220). Voice agent unchanged
  (PID 1891190, restart count 99). Protected configuration hashes unchanged.
- Live public downloads passed independent membership-answer comparisons for all
  410 Feature usage learner rows and all 18 Progress Pulse learner rows. Every
  exported learner had both fields populated from the correct saved answers.
  Both branch-filtered exports, numeric metrics, shifted score formatting and
  frozen learner details passed. No learner or enrollment records were changed.
- Initial SSH access timed out; the user restored approved access and deployment
  then completed through the documented SSH route. No access permissions changed.
- Local verification log: `/private/tmp/spasht-export-enrollment-production-smoke.log`.
