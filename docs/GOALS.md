# Goals (slice 1, Elevate only)

Operational specification. Goals lets a learner (self goals) or an Owner/Admin (admin goals) set a practice target: *N sessions, optionally with a focus area, a minimum length and a minimum score, by a due date.* Sessions count automatically.

**Status:** disabled by default. Nothing here enables Goals for any workspace. Enabling is a separate, authorised release step (see Rollout).

Out of scope for slice 1: scenarios, courses, Replay counting, reminders and notifications.

## Product rules

| Rule | Behaviour |
| --- | --- |
| Who | Learners create self goals. Owners/Admins create admin goals for everyone, for learners matching workspace fields, or for chosen learners (API). |
| One switch | A session counts only if it is **Tracked in Pulse**. Skipped, untracked, discarded, snapshot, Prepare-owned and non-Communication sessions never count. |
| Assignment | Automatic for matching learners at creation, and for learners who join or whose answers start to match later (`autoAssignNew`). A session counts only if it started at or after the learner's `assignedAt`. |
| Removal | Removing a learner (only before they have a counted session) keeps a tombstone. Automatic assignment never re-adds them. Only an admin "Add back" does, and it restarts `assignedAt`. |
| Due date | A goal's due date is a calendar day in the goal's own time zone, **copied from the workspace at creation** and never changed. The day is inclusive. A session after the due date still counts, but as late. |
| Extensions | An admin can extend one learner's due date (later than the goal's, never earlier than an existing extension). |
| Threshold | Compared per session, in tenths. With a focus area it is that skill's raw score. With **Any** it is the *overall* communication score, labelled "overall score". Not available for Filler Words or Action Items. Pacing needs measurable pace evidence. |
| Status | One SQL rule (`goal_status`), first match wins: Paused (suspended member), Completed on time, Completed late, Closed (archived), Overdue, **At risk** (70% of the time elapsed and under 50% of the target done on time), In progress, Not started. |
| Archive | Archived goals show **current, recalculated** results; no new sessions count. They are not "frozen". An Excel export is a record as of the moment it is generated. |
| Criteria lock | Criteria and due date are editable until the first session counts. The lock is permanent (`firstCreditAt` is set by a trigger and never cleared, even if the session is later skipped or discarded). Duplicate the goal to change them afterwards. |
| Deleting | Self goals: owner, any time. Admin goals: only before the first counted session; otherwise archive. |

Learner wording: "Practising toward…" (only for goals the chosen focus can count toward), pending analysis, explicit threshold type, a reason for every session that did not count, and "Completed on time" versus "Completed late".

## Data model

`Goal`, `GoalAssignment`, `GoalSessionCredit` (migration `20261222090000_goals`, RLS ENABLE + FORCE, listed in `WORKSPACE_RLS_TABLES`). A credit is a derived row: `(assignment, session, minutes, goalVersion)`. Credits are ordered by `(sessionStartedAt, sessionId)`; the first `targetSessions` decide completion, on time versus late is judged by `goal_credit_on_time` (exclusive next local midnight in the goal's zone).

Database functions: `goal_status`, `goal_credit_on_time`, `goal_assignment_summary` (security invoker, set based), `goal_audience_valid` / `goal_audience_matches` (fail closed against the workspace's current filterable fields), `goal_credit_permitted` (the insert policy), `goal_feature_active`, `goal_apply_membership`, and `workspace_job_scopes` arms `goal_reconciliation` and `goal_membership_sync`.

### Who may write what (enforced by triggers and policies)

| Writer | May write |
| --- | --- |
| Credit trigger | `firstCreditAt` on Goal and GoalAssignment (only at trigger depth 2; never cleared) |
| Learner or job (reader not manager) | credits (insert under `goal_credit_permitted`, delete own), `seenCreditCount`, `reconcileGen` (increase only), `reconciledGen`, `verifiedAt`, `verifyCursor`, `verifyGen` |
| Owner/Admin (manager reader, admin goals only) | goal criteria while unlocked, archive/restore, assignments (insert), `dueDateOverride` (extend only), removal (only while the assignment has no first credit), re-add, `reconcileGen` increase |
| Nobody (managers included) | delete credits or assignments; edit locked criteria; clear a marker |
| Member erasure | delete the member's credits, assignments and self goals; unlink `createdById` on admin goals |

The single application writer of credits is `apps/server/src/goals/reconcile.ts`; `test/goals-writer-inventory.test.ts` fails if another module writes them.

## Counting and recovery

One domain service, three entry points, all calling the same `qualifySession` rule:

1. **Immediate hooks** (`goalsAfterSessionChange`, after the writer's own transaction commits) in: Pulse tracking (`saveSkillScoresToPulse`, legacy writer, track, skip), analytics, session end, session discard, metrics, pace reconciliation, delivery alignment, audio enrichment and inactivity completion. Membership hooks (`goalsApplyMembership`, savepoint-wrapped, inside the acceptance transaction): invitation acceptance, workspace acceptance, member reactivation, profile edits. **A Goals failure never fails the writer.** It is caught, logged and flags the learner's assignments (`reconcileGen`).
2. **Recovery sweep** (every 15 minutes, `startGoalJobs`): assignments with `reconcileGen > reconciledGen` or no full verification in 24 hours. Verification of one assignment (`verifyAssignment`) reads generation G, removes credits of sessions that stopped qualifying (one set-based statement), pages the learner's tracked Elevate sessions since `assignedAt` (50 per page, 200 per run, cursor stored per generation), then acknowledges G conditionally (`reconciledGen <= G`). A request made meanwhile bumps the generation above G and stays due; a new generation restarts an unfinished pass.
3. **Membership sync** (same cadence): active learners with no assignment row for an open auto-assign goal, including learners with no sessions at all.

Concurrency: `goal_credit_permitted` locks Goal then Assignment (`FOR NO KEY UPDATE` while their marker is null, `FOR SHARE` afterwards), then the credit. Admin edits lock Goal before Assignment and never lock Session. This avoids the share-to-update upgrade deadlock; the database test proves a naive `FOR SHARE` design deadlocks (40P01) and this one does not.

**Known limits (no recovery guarantee is claimed beyond these):**

- A writer inside another transaction that clears pace evidence (`requestDeliveryAlignment`) is healed by the 24-hour verification, not immediately.
- The sweep works through at most 25 assignments per learner scope per run and 200 sessions per assignment per run. Very large histories take several cycles.
- Organization discovery is paged (50 per page, 40 pages); beyond 2,000 due learners in one pass the rest wait for the next 15-minute cycle.
- Personal sweeps are capped at 500 assignments per run.

## Access, kill switch and isolation

- Global flag `goals` (PlatformFeatureFlag, seeded hidden and disabled, audience SELECTED_USERS) is the kill switch. Organizations additionally need the workspace entitlement and setting (`WorkspaceFeature goals`); Personal needs an individual grant. `goal_feature_active()` applies flag plus entitlement for admin routes, jobs and the late-join hook.
- With Goals off: learner API answers 403, admin API 403 `GOALS_UNAVAILABLE`, sweeps do nothing, hooks return before any query, and the web UI renders nothing. Core practice, tracking and membership acceptance are unaffected (tested).
- Web: every Goals request, cache and async continuation is keyed by person and workspace; previous data is masked immediately on a change and late responses or writes are dropped.

## API

Learner (`/api/goals`, identity token plus workspace header): `GET /`, `POST /`, `PATCH /:id`, `DELETE /:id` (self goals), `GET /for-session/:sessionId`.

Admin (`/api/workspaces/current/admin/goals`, workspace token, Owner/Admin): `GET /`, `POST /audience-preview`, `POST /`, `GET /:goalId` (completion table), `PATCH`, `DELETE`, `POST /:goalId/archive|restore|duplicate|assign|recalculate`, `GET /:goalId/assignments/:assignmentId/sessions`, `POST /:goalId/assignments/:assignmentId/extend|remove|readd`, `GET /:goalId/export.xlsx`. The admin UI offers "everyone" and "matching workspace fields"; "chosen learners" is API only in slice 1.

## Tests

`workspace-goals-database.test.ts` (restricted role: isolation, permanence, tombstones, column writers, erasure, job discovery, concurrency, status table), `goals-reconcile-database.test.ts` (counting, drift healing, generation acknowledgement, paging, partial failure, kill switch, hooks never throw), `goals-api-database.test.ts` (use cases), `goals-qualification.test.ts`, `goals-writer-inventory.test.ts`, and web `components/goals/goals.test.ts`. The Goals database suites serialize on an advisory lock because the recovery sweep deliberately visits every workspace.

## Rollout and rollback

1. Ship the migration first (additive; `prisma migrate deploy`). Goals stays disabled: the flag is seeded hidden and disabled.
2. Ship the code. Until the flag opens, no hook queries Goals and no job runs.
3. Enable in order: the global flag (visible, enabled, audience selected users), then one workspace's `goals` entitlement and setting, then (Personal only) individual grants. Enabling any workspace (for example KLSVDIT) is a separate authorised step.
4. Rollback: switch the global flag off (immediate kill switch; data is kept). The migration is additive and needs no rollback for the code to be reverted; dropping the three tables is a deliberate data-loss step and must not be part of a routine rollback.

## Review round 1 changes (rules added or clarified)
- **Self-goal contract.** The browser sends `timeZone` on create; the server accepts it for self goals only (strict schema). A shared fixture (`apps/server/test/fixtures/goals-self-goal-contract.json`) is asserted by both the web client test and the server HTTP contract test.
- **Admin audience.** Everyone, a field rule, or chosen learners (search by name or email, up to 500 per assignment). Automatic assignment is not offered for chosen learners.
- **Completion table.** Paged 100 at a time in a stable order with a total; the UI shows "x–y of N". "Assigned" excludes suspended learners (they are shown in their own count).
- **Deadlines.** Per-learner and bulk extension (`POST …/goals/:id/extend`, 1–500 assignments), and "Extend for everyone" moves the goal's own due date later. Due dates only move later.
- **Edit after the first counted session.** Name, description and a later due date stay editable; focus area, sessions, minutes and score are locked. Archived goals are read-only.
- **Audit.** Content-free `workspaceAudit` events: goal_created/updated/archived/restored/deleted/duplicated/assigned/recalculated/due_extended/learner_removed/learner_readded.
- **Archived goals.** A session that would qualify shows "goal archived", not "pending analysis".
- **Recovery.** Full verification also removes credits whose session focus no longer matches the goal. The 15-minute sweep is fair: assignments that fail or are denied are moved to the back of the queue so they cannot use up the per-run cap.
- **Web identity.** Admin pages key loaded data by person, workspace, goal and page; anything else is masked immediately and late responses are dropped. Actions always use the id of the goal on screen.
