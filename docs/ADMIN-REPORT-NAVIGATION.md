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
