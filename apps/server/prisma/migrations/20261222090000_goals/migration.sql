-- Goals, slice 1 (Elevate only): Goal, GoalAssignment, GoalSessionCredit.
-- Additive. Ship this migration before the code that writes it. The three table names are added to
-- WORKSPACE_RLS_TABLES in the same code release, never before the migration is applied.
-- Design notes live in docs/GOALS.md. Locking strategy: see goal_credit_permitted.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
CREATE TABLE "Goal" (
  "workspaceId"      TEXT NOT NULL DEFAULT '',
  "workspaceKind"    "WorkspaceKind" NOT NULL DEFAULT 'PERSONAL',
  "id"               TEXT NOT NULL,
  "source"           TEXT NOT NULL,
  "ownerId"          TEXT,
  "createdById"      TEXT,
  "title"            VARCHAR(120) NOT NULL,
  "description"      VARCHAR(500),
  "focusArea"        TEXT,
  "targetSessions"   INTEGER NOT NULL,
  "minMinutes"       INTEGER,
  "thresholdScore"   DECIMAL(3,1),
  "dueDate"          DATE NOT NULL,
  "timeZone"         TEXT NOT NULL,
  "status"           TEXT NOT NULL DEFAULT 'active',
  "archivedAt"       TIMESTAMPTZ(3),
  "audienceMode"     TEXT NOT NULL,
  "audience"         JSONB NOT NULL DEFAULT '{}',
  "autoAssignNew"    BOOLEAN NOT NULL DEFAULT false,
  "criteriaVersion"  INTEGER NOT NULL DEFAULT 1,
  "firstCreditAt"    TIMESTAMPTZ(3),
  "duplicatedFromId" TEXT,
  "createdAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Goal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Goal_source_check" CHECK ("source" IN ('self','admin')),
  CONSTRAINT "Goal_shape_check" CHECK (
    ("source"='self' AND "ownerId" IS NOT NULL AND "createdById" IS NULL AND "audienceMode"='self' AND NOT "autoAssignNew")
    OR ("source"='admin' AND "ownerId" IS NULL AND "audienceMode" IN ('everyone','rule','individual')
        AND (NOT "autoAssignNew" OR "audienceMode" IN ('everyone','rule')))),
  CONSTRAINT "Goal_focus_check" CHECK ("focusArea" IS NULL OR "focusArea" IN
    ('clarity','confidence','engagement','pacing','structure','conciseness','filler_words','action_items')),
  CONSTRAINT "Goal_target_check" CHECK ("targetSessions" BETWEEN 1 AND 200),
  CONSTRAINT "Goal_minutes_check" CHECK ("minMinutes" IS NULL OR "minMinutes" BETWEEN 1 AND 120),
  CONSTRAINT "Goal_threshold_check" CHECK ("thresholdScore" IS NULL OR (
    "thresholdScore" BETWEEN 0 AND 10 AND ("focusArea" IS NULL OR "focusArea" NOT IN ('filler_words','action_items')))),
  CONSTRAINT "Goal_title_check" CHECK (length(btrim("title")) > 0),
  CONSTRAINT "Goal_status_check" CHECK (("status"='active' AND "archivedAt" IS NULL) OR ("status"='archived' AND "archivedAt" IS NOT NULL)),
  CONSTRAINT "Goal_audience_check" CHECK (jsonb_typeof("audience")='object'),
  CONSTRAINT "Goal_version_check" CHECK ("criteriaVersion" >= 1)
);

CREATE TABLE "GoalAssignment" (
  "workspaceId"     TEXT NOT NULL DEFAULT '',
  "workspaceKind"   "WorkspaceKind" NOT NULL DEFAULT 'PERSONAL',
  "id"              TEXT NOT NULL,
  "goalId"          TEXT NOT NULL,
  "userId"          TEXT NOT NULL,
  "via"             TEXT NOT NULL,
  "assignedAt"      TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "dueDateOverride" DATE,
  "extendedById"    TEXT,
  "extendedAt"      TIMESTAMPTZ(3),
  "firstCreditAt"   TIMESTAMPTZ(3),
  "removedAt"       TIMESTAMPTZ(3),
  "removedById"     TEXT,
  "reconcileGen"    INTEGER NOT NULL DEFAULT 0,
  "reconciledGen"   INTEGER NOT NULL DEFAULT 0,
  "verifiedAt"      TIMESTAMPTZ(3),
  "verifyCursor"    TEXT,
  "verifyGen"       INTEGER NOT NULL DEFAULT 0,
  "seenCreditCount" INTEGER NOT NULL DEFAULT 0,
  "createdAt"       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GoalAssignment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GoalAssignment_via_check" CHECK ("via" IN ('self','individual','rule','late_join')),
  CONSTRAINT "GoalAssignment_gen_check" CHECK ("reconcileGen" >= 0 AND "reconciledGen" >= 0 AND "reconciledGen" <= "reconcileGen"),
  CONSTRAINT "GoalAssignment_removed_check" CHECK (("removedAt" IS NULL) = ("removedById" IS NULL)),
  CONSTRAINT "GoalAssignment_seen_check" CHECK ("seenCreditCount" >= 0)
);

CREATE TABLE "GoalSessionCredit" (
  "workspaceId"      TEXT NOT NULL DEFAULT '',
  "workspaceKind"    "WorkspaceKind" NOT NULL DEFAULT 'PERSONAL',
  "id"               TEXT NOT NULL,
  "assignmentId"     TEXT NOT NULL,
  "goalId"           TEXT NOT NULL,
  "userId"           TEXT NOT NULL,
  "sessionId"        TEXT NOT NULL,
  "sessionStartedAt" TIMESTAMPTZ(3) NOT NULL,
  "minutes"          INTEGER NOT NULL,
  "goalVersion"      INTEGER NOT NULL,
  "createdAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GoalSessionCredit_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GoalSessionCredit_minutes_check" CHECK ("minutes" >= 0),
  CONSTRAINT "GoalSessionCredit_version_check" CHECK ("goalVersion" >= 1)
);

CREATE UNIQUE INDEX "GoalAssignment_goalId_userId_key" ON "GoalAssignment"("goalId","userId");
CREATE UNIQUE INDEX "GoalAssignment_id_goalId_key" ON "GoalAssignment"("id","goalId");
CREATE UNIQUE INDEX "GoalSessionCredit_assignmentId_sessionId_key" ON "GoalSessionCredit"("assignmentId","sessionId");
CREATE INDEX "Goal_workspaceId_status_dueDate_idx" ON "Goal"("workspaceId","status","dueDate");
CREATE INDEX "Goal_ownerId_idx" ON "Goal"("ownerId");
CREATE INDEX "GoalAssignment_workspaceId_userId_idx" ON "GoalAssignment"("workspaceId","userId");
CREATE INDEX "GoalAssignment_userId_removedAt_idx" ON "GoalAssignment"("userId","removedAt");
CREATE INDEX "GoalAssignment_verifiedAt_idx" ON "GoalAssignment"("verifiedAt");
CREATE INDEX "GoalSessionCredit_goalId_userId_idx" ON "GoalSessionCredit"("goalId","userId");
CREATE INDEX "GoalSessionCredit_sessionId_idx" ON "GoalSessionCredit"("sessionId");
CREATE INDEX "GoalSessionCredit_assignmentId_sessionStartedAt_sessionId_idx" ON "GoalSessionCredit"("assignmentId","sessionStartedAt","sessionId");

ALTER TABLE "Goal" ADD CONSTRAINT "Goal_workspaceId_workspaceKind_fkey" FOREIGN KEY ("workspaceId","workspaceKind") REFERENCES "Workspace"("id","kind") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "Goal" ADD CONSTRAINT "Goal_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Goal" ADD CONSTRAINT "Goal_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "GoalAssignment" ADD CONSTRAINT "GoalAssignment_workspaceId_workspaceKind_fkey" FOREIGN KEY ("workspaceId","workspaceKind") REFERENCES "Workspace"("id","kind") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "GoalAssignment" ADD CONSTRAINT "GoalAssignment_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GoalAssignment" ADD CONSTRAINT "GoalAssignment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GoalSessionCredit" ADD CONSTRAINT "GoalSessionCredit_workspaceId_workspaceKind_fkey" FOREIGN KEY ("workspaceId","workspaceKind") REFERENCES "Workspace"("id","kind") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "GoalSessionCredit" ADD CONSTRAINT "GoalSessionCredit_assignmentId_goalId_fkey" FOREIGN KEY ("assignmentId","goalId") REFERENCES "GoalAssignment"("id","goalId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GoalSessionCredit" ADD CONSTRAINT "GoalSessionCredit_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GoalSessionCredit" ADD CONSTRAINT "GoalSessionCredit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GoalSessionCredit" ADD CONSTRAINT "GoalSessionCredit_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Pure functions (no privileges): the only audience matcher and the only status rule
-- ---------------------------------------------------------------------------

-- Is the stored audience still consistent with the workspace's current enrollment fields?
-- audience = {"selections":[{"fieldId":"branch","values":["CSE","__none__"]}]}; fields = enrollmentSettings.fields
CREATE FUNCTION public.goal_audience_valid(p_audience jsonb, p_fields jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
 SELECT jsonb_typeof(p_audience->'selections')='array'
  AND jsonb_array_length(p_audience->'selections') BETWEEN 1 AND 10
  AND jsonb_typeof(coalesce(p_fields,'[]'::jsonb))='array'
  AND NOT EXISTS (
   SELECT 1 FROM jsonb_array_elements(p_audience->'selections') sel
   WHERE jsonb_typeof(sel)<>'object'
    OR jsonb_typeof(sel->'values')<>'array'
    OR jsonb_array_length(sel->'values') NOT BETWEEN 1 AND 10
    OR NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(coalesce(p_fields,'[]'::jsonb)) f
      WHERE f->>'id' = sel->>'fieldId' AND coalesce((f->>'filterable')::boolean,false) AND f->>'type' IN ('dropdown','radio','checkbox'))
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(sel->'values') v
      WHERE jsonb_typeof(v)<>'string' OR (v #>> '{}' <> '__none__' AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(coalesce(p_fields,'[]'::jsonb)) f, jsonb_array_elements_text(f->'options') o
        WHERE f->>'id' = sel->>'fieldId' AND o = v #>> '{}'))))
  AND (SELECT count(DISTINCT sel->>'fieldId') FROM jsonb_array_elements(p_audience->'selections') sel)
    = jsonb_array_length(p_audience->'selections')
$$;

-- OR within a field, AND across fields, '__none__' = unanswered; answers are a string or an array.
-- Fails closed: an invalid audience matches nobody, so it can never widen through the AND.
CREATE FUNCTION public.goal_audience_matches(p_audience jsonb, p_responses jsonb, p_fields jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
 SELECT public.goal_audience_valid(p_audience, p_fields) AND NOT EXISTS (
  SELECT 1 FROM jsonb_array_elements(p_audience->'selections') sel
  WHERE NOT EXISTS (
   SELECT 1 FROM jsonb_array_elements_text(sel->'values') v
   WHERE CASE WHEN v = '__none__'
     THEN (coalesce(p_responses,'{}'::jsonb) -> (sel->>'fieldId') IS NULL
       OR coalesce(p_responses,'{}'::jsonb) -> (sel->>'fieldId') IN ('null'::jsonb,'""'::jsonb,'[]'::jsonb))
     ELSE (coalesce(p_responses,'{}'::jsonb) -> (sel->>'fieldId') = to_jsonb(v)
       OR (jsonb_typeof(coalesce(p_responses,'{}'::jsonb) -> (sel->>'fieldId'))='array'
           AND coalesce(p_responses,'{}'::jsonb) -> (sel->>'fieldId') @> jsonb_build_array(v))) END))
$$;

-- On time: the session started before local midnight that ends the due date, in the goal's own zone.
CREATE FUNCTION public.goal_credit_on_time(p_started timestamptz, p_due date, p_zone text) RETURNS boolean
LANGUAGE sql STABLE AS $$ SELECT p_started < ((p_due + 1)::timestamp AT TIME ZONE p_zone) $$;

-- The only status rule. First matching row wins; the constants 0.7 and 0.5 live here.
CREATE FUNCTION public.goal_status(
  p_archived boolean, p_member_state text, p_target integer, p_on_time integer, p_total integer,
  p_due date, p_assigned_at timestamptz, p_zone text, p_now timestamptz DEFAULT now()
) RETURNS text LANGUAGE sql STABLE AS $$
 SELECT CASE
  WHEN coalesce(p_member_state,'ACTIVE') = 'SUSPENDED' THEN 'suspended'
  WHEN p_on_time >= p_target THEN 'completed'
  WHEN p_total >= p_target THEN 'completed_late'
  WHEN p_archived THEN 'closed'
  WHEN (p_now AT TIME ZONE p_zone)::date > p_due THEN 'overdue'
  WHEN ((p_now AT TIME ZONE p_zone)::date - (p_assigned_at AT TIME ZONE p_zone)::date)::numeric
       / GREATEST(p_due - (p_assigned_at AT TIME ZONE p_zone)::date + 1, 1) >= 0.7
       AND p_on_time < 0.5 * p_target THEN 'at_risk'
  WHEN p_on_time >= 1 THEN 'in_progress'
  ELSE 'not_started' END
$$;

-- Set-based summary for one goal (or one learner on it). SECURITY INVOKER: row policies decide who sees what.
CREATE FUNCTION public.goal_assignment_summary(p_goal text, p_user text DEFAULT NULL, p_now timestamptz DEFAULT now())
RETURNS TABLE("assignmentId" text, "userId" text, "via" text, "assignedAt" timestamptz, "effectiveDueDate" date, "extended" boolean,
  "onTime" integer, "total" integer, "lastCountedAt" timestamptz, "completedAt" timestamptz, "status" text)
LANGUAGE sql STABLE AS $$
 WITH a AS (
  SELECT x.*, g."targetSessions" AS target, g."timeZone" AS zone, g.status = 'archived' AS archived,
    GREATEST(g."dueDate", coalesce(x."dueDateOverride", g."dueDate")) AS due, x."dueDateOverride" > g."dueDate" AS ext
  FROM "GoalAssignment" x JOIN "Goal" g ON g.id = x."goalId"
  WHERE x."goalId" = p_goal AND x."removedAt" IS NULL AND (p_user IS NULL OR x."userId" = p_user)),
 c AS (
  SELECT cr."assignmentId", cr."sessionStartedAt",
    row_number() OVER (PARTITION BY cr."assignmentId" ORDER BY cr."sessionStartedAt", cr."sessionId") AS rn,
    public.goal_credit_on_time(cr."sessionStartedAt", a.due, a.zone) AS ontime
  FROM "GoalSessionCredit" cr JOIN a ON a.id = cr."assignmentId"),
 s AS (
  SELECT "assignmentId", count(*) FILTER (WHERE ontime)::integer AS on_time, count(*)::integer AS total,
    max("sessionStartedAt") AS last_at
  FROM c GROUP BY "assignmentId")
 SELECT a.id, a."userId", a.via, a."assignedAt", a.due, coalesce(a.ext,false),
   coalesce(s.on_time,0), coalesce(s.total,0), s.last_at,
   (SELECT c."sessionStartedAt" FROM c WHERE c."assignmentId" = a.id AND c.rn = a.target),
   public.goal_status(a.archived, m.state::text, a.target, coalesce(s.on_time,0), coalesce(s.total,0), a.due, a."assignedAt", a.zone, p_now)
 FROM a LEFT JOIN s ON s."assignmentId" = a.id
 LEFT JOIN "WorkspaceMember" m ON m."workspaceId" = a."workspaceId" AND m."userId" = a."userId"
$$;

-- ---------------------------------------------------------------------------
-- Definer helpers (pinned search_path; actor and workspace re-read from settings)
-- ---------------------------------------------------------------------------

-- Workspace-level gate: global kill switch (platform flag) and, in organizations, the workspace entitlement.
-- Member-level overrides are applied by the application scope; this gates definer hooks and job discovery.
CREATE FUNCTION public.goal_feature_active(p_workspace text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
 SELECT EXISTS (SELECT 1 FROM public."PlatformFeatureFlag" f WHERE f.feature='goals' AND NOT f.hidden AND NOT f.disabled)
  AND EXISTS (SELECT 1 FROM public."Workspace" w WHERE w.id=p_workspace AND w.state='ACTIVE' AND (w.kind='PERSONAL' OR EXISTS (
    SELECT 1 FROM public."WorkspaceFeature" wf WHERE wf."workspaceId"=w.id AND wf.feature='goals' AND wf.entitled AND wf.enabled)))
$$;

CREATE FUNCTION public.goal_is_admin_goal(p_goal text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
 SELECT EXISTS (SELECT 1 FROM public."Goal" g WHERE g.id=p_goal AND g.source='admin') $$;

-- A learner sees a goal when they hold a live (not removed) assignment to it.
CREATE FUNCTION public.goal_visible_to_actor(p_goal text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
 SELECT EXISTS (SELECT 1 FROM public."GoalAssignment" a WHERE a."goalId"=p_goal AND a."removedAt" IS NULL
  AND public.session_workspace_permits(a."workspaceId", a."workspaceKind", a."userId")) $$;

-- A learner may create the assignment of their own self goal, and nothing else.
CREATE FUNCTION public.goal_self_assignment_permitted(p_goal text, p_user text, p_via text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
 SELECT p_via='self' AND EXISTS (SELECT 1 FROM public."Goal" g WHERE g.id=p_goal AND g.source='self' AND g."ownerId"=p_user
  AND public.session_workspace_permits(g."workspaceId", g."workspaceKind", p_user)) $$;

-- Structural check for a credit written by the learner. It validates the session against the
-- assignment and goal and rejects a stale criteriaVersion. Scores and minutes are decided in TypeScript.
--
-- LOCKING STRATEGY (no lock upgrades, one global order: Goal, then GoalAssignment, then Credit):
--  * While a marker (firstCreditAt) is still NULL, the helper takes FOR NO KEY UPDATE, the same strength the
--    marker trigger needs, so first-credit contenders queue instead of upgrading a shared lock (a
--    FOR SHARE followed by UPDATE from two sessions is a classic upgrade deadlock).
--  * Once the marker is set (it is never cleared) the trigger no longer writes, so FOR SHARE is enough and
--    credits for different learners proceed in parallel.
--  * Both modes conflict with an admin UPDATE/DELETE of the goal or assignment, so a criteria edit, archive,
--    removal or delete is serialized against every credit; the edit then sees the marker, or the credit
--    sees the new version/status and is rejected.
--  * Admin paths take Goal before Assignment and never lock Session rows.
CREATE FUNCTION public.goal_credit_permitted(p_assignment text, p_goal text, p_session text, p_version integer) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
DECLARE g public."Goal"%ROWTYPE; a public."GoalAssignment"%ROWTYPE; s public."Session"%ROWTYPE; marker timestamptz;
BEGIN
 SELECT "firstCreditAt" INTO marker FROM public."Goal" WHERE id=p_goal;
 IF NOT FOUND THEN RETURN false; END IF;
 IF marker IS NULL THEN SELECT * INTO g FROM public."Goal" WHERE id=p_goal FOR NO KEY UPDATE;
 ELSE SELECT * INTO g FROM public."Goal" WHERE id=p_goal FOR SHARE; END IF;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT "firstCreditAt" INTO marker FROM public."GoalAssignment" WHERE id=p_assignment AND "goalId"=p_goal;
 IF NOT FOUND THEN RETURN false; END IF;
 IF marker IS NULL THEN SELECT * INTO a FROM public."GoalAssignment" WHERE id=p_assignment AND "goalId"=p_goal FOR NO KEY UPDATE;
 ELSE SELECT * INTO a FROM public."GoalAssignment" WHERE id=p_assignment AND "goalId"=p_goal FOR SHARE; END IF;
 IF NOT FOUND THEN RETURN false; END IF;
 IF g.status <> 'active' OR g."criteriaVersion" <> p_version OR a."removedAt" IS NOT NULL THEN RETURN false; END IF;
 SELECT * INTO s FROM public."Session" WHERE id=p_session;
 IF NOT FOUND THEN RETURN false; END IF;
 RETURN s."userId"=a."userId" AND s."workspaceId"=a."workspaceId" AND s.module='elevate' AND s.purpose='COMMUNICATION'
  AND s."endedAt" IS NOT NULL AND s."discardedAt" IS NULL AND s."progressPulseStatus"='tracked'
  AND s."focusArea" IS DISTINCT FROM 'snapshot'
  AND NOT EXISTS (SELECT 1 FROM public."PreparationPractice" pp WHERE pp."sessionId"=s.id)
  AND (s."startedAt" AT TIME ZONE 'UTC') >= a."assignedAt"
  AND (g."focusArea" IS NULL OR s."focusArea" = g."focusArea");
END $$;

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

-- Goal ownership: workspace is verified or inferred; Personal workspaces hold self goals only.
CREATE FUNCTION public.assign_goal_workspace() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
DECLARE parent public."Workspace"%ROWTYPE; ctx text; actor text; target text;
BEGIN
 IF TG_OP='UPDATE' THEN
  IF NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId" OR NEW."workspaceKind" IS DISTINCT FROM OLD."workspaceKind"
   OR NEW."source" IS DISTINCT FROM OLD."source" OR NEW."ownerId" IS DISTINCT FROM OLD."ownerId"
   OR NEW."timeZone" IS DISTINCT FROM OLD."timeZone" OR NEW."duplicatedFromId" IS DISTINCT FROM OLD."duplicatedFromId"
   OR NEW."audienceMode" IS DISTINCT FROM OLD."audienceMode" THEN
   RAISE EXCEPTION 'Goal ownership, source, time zone and audience type are immutable' USING ERRCODE='23514';
  END IF;
  IF NEW."createdById" IS DISTINCT FROM OLD."createdById" AND NEW."createdById" IS NOT NULL THEN
   RAISE EXCEPTION 'Goal creator is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 ctx := nullif(current_setting('app.workspace_id',true),'');
 actor := nullif(current_setting('app.workspace_actor_id',true),'');
 target := nullif(NEW."workspaceId",'');
 IF target IS NULL THEN
  target := coalesce(ctx, CASE WHEN NEW."source"='self' THEN public.ensure_personal_workspace(NEW."ownerId") END);
 ELSIF ctx IS NOT NULL AND target <> ctx THEN
  RAISE EXCEPTION 'Goal workspace does not match the verified workspace' USING ERRCODE='42501';
 END IF;
 SELECT * INTO parent FROM public."Workspace" WHERE id=target;
 IF parent.id IS NULL THEN RAISE EXCEPTION 'Unknown goal workspace' USING ERRCODE='23503'; END IF;
 IF parent.kind='PERSONAL' THEN
  IF NEW."source"<>'self' OR parent."personalOwnerId" IS DISTINCT FROM NEW."ownerId" THEN
   RAISE EXCEPTION 'Personal workspaces hold only the owner''s self goals' USING ERRCODE='23514';
  END IF;
 ELSE
  IF parent.state <> 'ACTIVE' THEN RAISE EXCEPTION 'Goal workspace is not active' USING ERRCODE='23514'; END IF;
  IF NEW."source"='self' AND NOT EXISTS (SELECT 1 FROM public."WorkspaceMember" m
    WHERE m."workspaceId"=parent.id AND m."userId"=NEW."ownerId" AND m.state='ACTIVE') THEN
   RAISE EXCEPTION 'Self goal owner must be an active workspace member' USING ERRCODE='23514';
  END IF;
  IF NEW."source"='admin' AND (NEW."createdById" IS NULL OR NEW."createdById" IS DISTINCT FROM actor OR NOT EXISTS (
    SELECT 1 FROM public."WorkspaceMember" m WHERE m."workspaceId"=parent.id AND m."userId"=NEW."createdById"
     AND m.state='ACTIVE' AND m.role IN ('OWNER','ADMIN'))) THEN
   RAISE EXCEPTION 'Admin goals are created by an active Owner or Admin of the workspace' USING ERRCODE='42501';
  END IF;
 END IF;
 PERFORM now() AT TIME ZONE parent."timeZone";
 NEW."workspaceId" := parent.id;
 NEW."workspaceKind" := parent.kind;
 NEW."timeZone" := parent."timeZone";           -- copied at creation and retained
 NEW."firstCreditAt" := NULL; NEW."criteriaVersion" := 1; NEW."status" := 'active'; NEW."archivedAt" := NULL;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.assign_goal_workspace() FROM PUBLIC;

-- Permanent criteria lock. firstCreditAt is set only by the credit trigger (trigger depth >= 2) and never cleared.
CREATE FUNCTION public.goal_criteria_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE criteria_changed boolean;
BEGIN
 IF NEW."firstCreditAt" IS DISTINCT FROM OLD."firstCreditAt" THEN
  IF OLD."firstCreditAt" IS NOT NULL OR pg_trigger_depth() < 2 THEN
   RAISE EXCEPTION 'firstCreditAt is maintained by the system and never cleared' USING ERRCODE='42501';
  END IF;
 END IF;
 criteria_changed := NEW."focusArea" IS DISTINCT FROM OLD."focusArea" OR NEW."targetSessions" IS DISTINCT FROM OLD."targetSessions"
  OR NEW."minMinutes" IS DISTINCT FROM OLD."minMinutes" OR NEW."thresholdScore" IS DISTINCT FROM OLD."thresholdScore";
 IF OLD."firstCreditAt" IS NOT NULL AND criteria_changed THEN
  RAISE EXCEPTION 'Goal criteria are locked after the first counted session' USING ERRCODE='23514';
 END IF;
 IF OLD."firstCreditAt" IS NOT NULL AND NEW."dueDate" < OLD."dueDate" THEN
  RAISE EXCEPTION 'The due date cannot be shortened after the first counted session' USING ERRCODE='23514';
 END IF;
 IF NEW."criteriaVersion" IS DISTINCT FROM OLD."criteriaVersion" THEN
  RAISE EXCEPTION 'criteriaVersion is maintained by the system' USING ERRCODE='42501';
 END IF;
 IF criteria_changed OR NEW."dueDate" IS DISTINCT FROM OLD."dueDate" THEN NEW."criteriaVersion" := OLD."criteriaVersion" + 1; END IF;
 IF NEW."status" = 'archived' AND OLD."status" = 'active' THEN NEW."archivedAt" := coalesce(NEW."archivedAt", CURRENT_TIMESTAMP);
 ELSIF NEW."status" = 'active' THEN NEW."archivedAt" := NULL; END IF;
 RETURN NEW;
END $$;

-- Assignment ownership reuses assign_owned_workspace('userId'). This guard ties the assignment, goal and
-- credit rows together and keeps system-managed columns out of reach of the wrong actor.
CREATE FUNCTION public.protect_goal_links() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
DECLARE g public."Goal"%ROWTYPE; a public."GoalAssignment"%ROWTYPE; s_ws text; s_user text;
BEGIN
 IF TG_TABLE_NAME='GoalAssignment' THEN
  IF TG_OP='UPDATE' AND (NEW."goalId" IS DISTINCT FROM OLD."goalId" OR NEW."userId" IS DISTINCT FROM OLD."userId") THEN
   RAISE EXCEPTION 'GoalAssignment parent ownership is immutable' USING ERRCODE='23514';
  END IF;
  SELECT * INTO g FROM public."Goal" WHERE id=NEW."goalId";
  IF g.id IS NULL OR g."workspaceId" IS DISTINCT FROM NEW."workspaceId" THEN
   RAISE EXCEPTION 'Assignment and goal belong to different workspaces' USING ERRCODE='23514';
  END IF;
  IF g.source='self' AND (NEW."userId" IS DISTINCT FROM g."ownerId" OR NEW.via <> 'self') THEN
   RAISE EXCEPTION 'A self goal is assigned only to its owner' USING ERRCODE='23514';
  END IF;
  IF g.source='admin' AND (NEW.via = 'self' OR NEW."workspaceKind" <> 'ORGANIZATION') THEN
   RAISE EXCEPTION 'Admin goals are assigned inside an organization' USING ERRCODE='23514';
  END IF;
 ELSE
  IF TG_OP='UPDATE' THEN
   RAISE EXCEPTION 'Goal credits are immutable; delete and re-create' USING ERRCODE='23514';
  END IF;
  SELECT * INTO a FROM public."GoalAssignment" WHERE id=NEW."assignmentId" AND "goalId"=NEW."goalId";
  IF a.id IS NULL OR a."workspaceId" IS DISTINCT FROM NEW."workspaceId" OR a."userId" IS DISTINCT FROM NEW."userId" THEN
   RAISE EXCEPTION 'Credit and assignment belong to different workspaces or learners' USING ERRCODE='23514';
  END IF;
  SELECT "workspaceId","userId" INTO s_ws, s_user FROM public."Session" WHERE id=NEW."sessionId";
  IF s_ws IS DISTINCT FROM NEW."workspaceId" OR s_user IS DISTINCT FROM NEW."userId" THEN
   RAISE EXCEPTION 'Credit links records from different workspaces or learners' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.protect_goal_links() FROM PUBLIC;

-- Authorised writers of system columns on GoalAssignment (the permission matrix, enforced):
--   learner or job scope (reader not 'manager'): seenCreditCount, reconcileGen (increase only), reconciledGen
--       (non-decreasing, never above reconcileGen), verifiedAt, verifyCursor, verifyGen;
--   Owner/Admin (reader 'manager'), admin goals only: dueDateOverride (extend only) with extendedById/extendedAt,
--       removedAt/removedById (only while firstCreditAt is NULL), re-adding (clears removal and restarts assignedAt),
--       reconcileGen (increase only: Recalculate and criteria edits);
--   credit trigger: firstCreditAt, once, never cleared.
CREATE FUNCTION public.goal_assignment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE manager boolean := coalesce(current_setting('app.workspace_reader',true),'')='manager';
BEGIN
 IF TG_OP='INSERT' THEN
  NEW."assignedAt" := CURRENT_TIMESTAMP;
  NEW."dueDateOverride" := NULL; NEW."extendedById" := NULL; NEW."extendedAt" := NULL;
  NEW."firstCreditAt" := NULL; NEW."removedAt" := NULL; NEW."removedById" := NULL;
  NEW."reconcileGen" := 0; NEW."reconciledGen" := 0; NEW."verifiedAt" := NULL;
  NEW."verifyCursor" := NULL; NEW."verifyGen" := 0; NEW."seenCreditCount" := 0;
  RETURN NEW;
 END IF;
 IF NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN RAISE EXCEPTION 'createdAt is immutable' USING ERRCODE='23514'; END IF;
 IF NEW."firstCreditAt" IS DISTINCT FROM OLD."firstCreditAt" AND (OLD."firstCreditAt" IS NOT NULL OR pg_trigger_depth() < 2) THEN
  RAISE EXCEPTION 'firstCreditAt is maintained by the system and never cleared' USING ERRCODE='42501';
 END IF;
 IF NEW."reconcileGen" < OLD."reconcileGen" THEN RAISE EXCEPTION 'reconcileGen only increases' USING ERRCODE='23514'; END IF;
 IF manager THEN
  IF NEW."reconciledGen" IS DISTINCT FROM OLD."reconciledGen" OR NEW."verifiedAt" IS DISTINCT FROM OLD."verifiedAt"
   OR NEW."verifyCursor" IS DISTINCT FROM OLD."verifyCursor" OR NEW."verifyGen" IS DISTINCT FROM OLD."verifyGen"
   OR NEW."seenCreditCount" IS DISTINCT FROM OLD."seenCreditCount" THEN
   RAISE EXCEPTION 'Managers cannot write learner progress or recovery markers' USING ERRCODE='42501';
  END IF;
  IF NEW."dueDateOverride" IS DISTINCT FROM OLD."dueDateOverride"
   AND (NEW."dueDateOverride" IS NULL OR (OLD."dueDateOverride" IS NOT NULL AND NEW."dueDateOverride" < OLD."dueDateOverride")) THEN
   RAISE EXCEPTION 'A due date override can only extend' USING ERRCODE='23514';
  END IF;
  IF OLD."removedAt" IS NULL AND NEW."removedAt" IS NOT NULL AND OLD."firstCreditAt" IS NOT NULL THEN
   RAISE EXCEPTION 'A learner with a counted session cannot be removed' USING ERRCODE='23514';
  END IF;
  IF OLD."removedAt" IS NOT NULL AND NEW."removedAt" IS NULL THEN        -- explicit re-add restarts the counting window
   NEW."assignedAt" := CURRENT_TIMESTAMP; NEW.via := 'individual';
  ELSIF NEW."assignedAt" IS DISTINCT FROM OLD."assignedAt" OR NEW.via IS DISTINCT FROM OLD.via THEN
   RAISE EXCEPTION 'assignedAt and via change only when a removed learner is re-added' USING ERRCODE='23514';
  END IF;
 ELSE
  IF NEW."dueDateOverride" IS DISTINCT FROM OLD."dueDateOverride" OR NEW."extendedById" IS DISTINCT FROM OLD."extendedById"
   OR NEW."extendedAt" IS DISTINCT FROM OLD."extendedAt" OR NEW."removedAt" IS DISTINCT FROM OLD."removedAt"
   OR NEW."removedById" IS DISTINCT FROM OLD."removedById" OR NEW."assignedAt" IS DISTINCT FROM OLD."assignedAt"
   OR NEW.via IS DISTINCT FROM OLD.via THEN
   RAISE EXCEPTION 'Learners cannot change assignment terms' USING ERRCODE='42501';
  END IF;
  IF NEW."reconciledGen" < OLD."reconciledGen" OR (NEW."verifiedAt" IS NOT NULL AND OLD."verifiedAt" IS NOT NULL AND NEW."verifiedAt" < OLD."verifiedAt") THEN
   RAISE EXCEPTION 'Recovery markers only move forward' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;

-- Permanent markers, written in the same transaction as the credit that first counts.
CREATE FUNCTION public.goal_mark_first_credit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
BEGIN
 UPDATE public."Goal" SET "firstCreditAt"=CURRENT_TIMESTAMP WHERE id=NEW."goalId" AND "firstCreditAt" IS NULL;
 UPDATE public."GoalAssignment" SET "firstCreditAt"=CURRENT_TIMESTAMP WHERE id=NEW."assignmentId" AND "firstCreditAt" IS NULL;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.goal_mark_first_credit() FROM PUBLIC;

-- Trigger names sort alphabetically: ownership first, links second, guards last, markers after insert.
CREATE TRIGGER goal_a_identity BEFORE INSERT OR UPDATE ON "Goal" FOR EACH ROW EXECUTE FUNCTION public.assign_goal_workspace();
CREATE TRIGGER goal_b_guard BEFORE UPDATE ON "Goal" FOR EACH ROW EXECUTE FUNCTION public.goal_criteria_guard();
CREATE TRIGGER goalassignment_a_identity BEFORE INSERT OR UPDATE ON "GoalAssignment" FOR EACH ROW EXECUTE FUNCTION public.assign_owned_workspace('userId');
CREATE TRIGGER goalassignment_b_links BEFORE INSERT OR UPDATE ON "GoalAssignment" FOR EACH ROW EXECUTE FUNCTION public.protect_goal_links();
CREATE TRIGGER goalassignment_c_guard BEFORE INSERT OR UPDATE ON "GoalAssignment" FOR EACH ROW EXECUTE FUNCTION public.goal_assignment_guard();
CREATE TRIGGER goalcredit_a_identity BEFORE INSERT OR UPDATE ON "GoalSessionCredit" FOR EACH ROW EXECUTE FUNCTION public.assign_owned_workspace('userId');
CREATE TRIGGER goalcredit_b_links BEFORE INSERT OR UPDATE ON "GoalSessionCredit" FOR EACH ROW EXECUTE FUNCTION public.protect_goal_links();
CREATE TRIGGER goalcredit_z_marker AFTER INSERT ON "GoalSessionCredit" FOR EACH ROW EXECUTE FUNCTION public.goal_mark_first_credit();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------
ALTER TABLE "Goal" ENABLE ROW LEVEL SECURITY;           ALTER TABLE "Goal" FORCE ROW LEVEL SECURITY;
ALTER TABLE "GoalAssignment" ENABLE ROW LEVEL SECURITY; ALTER TABLE "GoalAssignment" FORCE ROW LEVEL SECURITY;
ALTER TABLE "GoalSessionCredit" ENABLE ROW LEVEL SECURITY; ALTER TABLE "GoalSessionCredit" FORCE ROW LEVEL SECURITY;

-- Goal. Personal rows follow the existing Personal convention (session_workspace_permits; the API filters by user).
CREATE POLICY goal_learner_read ON "Goal" FOR SELECT USING (public.goal_visible_to_actor("id"));
CREATE POLICY goal_self_owner ON "Goal" FOR ALL
  USING ("source"='self' AND public.session_workspace_permits("workspaceId","workspaceKind","ownerId"))
  WITH CHECK ("source"='self' AND public.session_workspace_permits("workspaceId","workspaceKind","ownerId"));
-- Managers never see self goals. Deleting an admin goal is refused once any credit has counted.
CREATE POLICY goal_manager_read ON "Goal" FOR SELECT USING ("source"='admin' AND public.workspace_manager_reads("workspaceId"));
CREATE POLICY goal_manager_insert ON "Goal" FOR INSERT WITH CHECK ("source"='admin' AND public.workspace_manager_reads("workspaceId"));
CREATE POLICY goal_manager_update ON "Goal" FOR UPDATE USING ("source"='admin' AND public.workspace_manager_reads("workspaceId"))
  WITH CHECK ("source"='admin' AND public.workspace_manager_reads("workspaceId"));
CREATE POLICY goal_manager_delete ON "Goal" FOR DELETE USING ("source"='admin' AND "firstCreditAt" IS NULL AND public.workspace_manager_reads("workspaceId"));
-- Member erasure removes the learner's self goals and unlinks erased creators from admin goals.
CREATE POLICY goal_erasure_read ON "Goal" FOR SELECT USING (public.workspace_member_erasure_permits("workspaceId", coalesce("ownerId","createdById")));
CREATE POLICY goal_erasure_delete ON "Goal" FOR DELETE USING ("source"='self' AND public.workspace_member_erasure_permits("workspaceId","ownerId"));
CREATE POLICY goal_erasure_unlink ON "Goal" FOR UPDATE USING ("source"='admin' AND public.workspace_member_erasure_permits("workspaceId","createdById"))
  WITH CHECK ("createdById" IS NULL);

-- GoalAssignment. Removed rows are hidden from the learner; managers see them so they can re-add.
CREATE POLICY assignment_owner_read ON "GoalAssignment" FOR SELECT USING ("removedAt" IS NULL AND public.session_workspace_permits("workspaceId","workspaceKind","userId"));
CREATE POLICY assignment_owner_insert ON "GoalAssignment" FOR INSERT WITH CHECK (
  public.session_workspace_permits("workspaceId","workspaceKind","userId") AND public.goal_self_assignment_permitted("goalId","userId","via"));
CREATE POLICY assignment_owner_update ON "GoalAssignment" FOR UPDATE USING ("removedAt" IS NULL AND public.session_workspace_permits("workspaceId","workspaceKind","userId"))
  WITH CHECK ("removedAt" IS NULL AND public.session_workspace_permits("workspaceId","workspaceKind","userId"));
CREATE POLICY assignment_manager_read ON "GoalAssignment" FOR SELECT USING (public.workspace_manager_reads("workspaceId") AND public.goal_is_admin_goal("goalId"));
CREATE POLICY assignment_manager_insert ON "GoalAssignment" FOR INSERT WITH CHECK (public.workspace_manager_reads("workspaceId") AND public.goal_is_admin_goal("goalId"));
CREATE POLICY assignment_manager_update ON "GoalAssignment" FOR UPDATE USING (public.workspace_manager_reads("workspaceId") AND public.goal_is_admin_goal("goalId"))
  WITH CHECK (public.workspace_manager_reads("workspaceId") AND public.goal_is_admin_goal("goalId"));
CREATE POLICY assignment_erasure_read ON "GoalAssignment" FOR SELECT USING (public.workspace_member_erasure_permits("workspaceId","userId"));
CREATE POLICY assignment_erasure_delete ON "GoalAssignment" FOR DELETE USING (public.workspace_member_erasure_permits("workspaceId","userId"));
-- No other DELETE policy: removal is a tombstone update, deletion cascades from the goal.

-- GoalSessionCredit. Learners write their own; the WITH CHECK helper validates structure and the criteria version.
CREATE POLICY credit_owner_read ON "GoalSessionCredit" FOR SELECT USING (public.session_workspace_permits("workspaceId","workspaceKind","userId"));
CREATE POLICY credit_owner_insert ON "GoalSessionCredit" FOR INSERT WITH CHECK (
  public.session_workspace_permits("workspaceId","workspaceKind","userId")
  AND public.goal_credit_permitted("assignmentId","goalId","sessionId","goalVersion"));
CREATE POLICY credit_owner_delete ON "GoalSessionCredit" FOR DELETE USING (public.session_workspace_permits("workspaceId","workspaceKind","userId"));
CREATE POLICY credit_manager_read ON "GoalSessionCredit" FOR SELECT USING (public.workspace_manager_reads("workspaceId") AND public.goal_is_admin_goal("goalId"));
CREATE POLICY credit_erasure_read ON "GoalSessionCredit" FOR SELECT USING (public.workspace_member_erasure_permits("workspaceId","userId"));
CREATE POLICY credit_erasure_delete ON "GoalSessionCredit" FOR DELETE USING (public.workspace_member_erasure_permits("workspaceId","userId"));

-- ---------------------------------------------------------------------------
-- Late-join hook: inserts only missing assignments; a removed learner keeps a tombstone row, so
-- ON CONFLICT DO NOTHING never re-adds them. It swallows its own errors (a subtransaction), so a failure
-- can never abort membership acceptance, reactivation or a profile save; the job heals the gap.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.goal_apply_membership(p_workspace text, p_user text, p_via text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
DECLARE actor text := nullif(current_setting('app.workspace_actor_id',true),''); n integer := 0; allowed boolean;
BEGIN
 BEGIN
  IF p_via NOT IN ('late_join','rule') OR NOT public.goal_feature_active(p_workspace) THEN RETURN 0; END IF;
  allowed := actor IS NOT NULL AND (actor = p_user OR EXISTS (SELECT 1 FROM public."WorkspaceMember" m
    WHERE m."workspaceId"=p_workspace AND m."userId"=actor AND m.state='ACTIVE' AND m.role IN ('OWNER','ADMIN')));
  IF NOT allowed THEN
   INSERT INTO public."WorkspaceAudit"(id,"workspaceId","actorUserId",action,"subjectId",metadata)
   VALUES (gen_random_uuid()::text, p_workspace, coalesce(actor,'unknown'), 'goal_assignment_failed', p_user, jsonb_build_object('reason','actor_mismatch'));
   RETURN 0;
  END IF;
  INSERT INTO public."GoalAssignment"(id,"goalId","userId",via,"workspaceId","workspaceKind")
  SELECT gen_random_uuid()::text, g.id, p_user, p_via, g."workspaceId", g."workspaceKind"
  FROM public."Goal" g
  JOIN public."Workspace" w ON w.id=g."workspaceId" AND w.kind='ORGANIZATION' AND w.state='ACTIVE'
  JOIN public."WorkspaceMember" m ON m."workspaceId"=g."workspaceId" AND m."userId"=p_user AND m.state='ACTIVE' AND m.role='LEARNER'
  WHERE g."workspaceId"=p_workspace AND g.source='admin' AND g.status='active' AND g."autoAssignNew"
   AND g."audienceMode" IN ('everyone','rule') AND (now() AT TIME ZONE g."timeZone")::date <= g."dueDate"
   AND (g."audienceMode"='everyone' OR public.goal_audience_matches(g.audience, m."enrollmentResponses", w."enrollmentSettings"->'fields'))
  ON CONFLICT ("goalId","userId") DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
 EXCEPTION WHEN OTHERS THEN
  BEGIN
   INSERT INTO public."WorkspaceAudit"(id,"workspaceId","actorUserId",action,"subjectId",metadata)
   VALUES (gen_random_uuid()::text, p_workspace, coalesce(actor,'unknown'), 'goal_assignment_failed', p_user,
     jsonb_build_object('sqlstate', SQLSTATE, 'message', left(SQLERRM, 200)));
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
  RETURN 0;
 END;
END $$;

-- ---------------------------------------------------------------------------
-- Job discovery. Same four-argument signature (grants and the one-argument wrapper stay). The Session query
-- is kept as is, inside the union; two Goals arms are added: assignments due for reconciliation, and learners
-- missing an assignment to an open auto-assign goal. Cursor, ordering and limit wrap the union.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.workspace_job_scopes(
  p_job text,
  p_after_workspace text,
  p_after_user text,
  p_limit integer
) RETURNS TABLE("workspaceId" text, "userId" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
 SELECT d."workspaceId", d."userId" FROM (
  SELECT s."workspaceId", s."userId" FROM public."Session" s
  JOIN public."Workspace" w ON w.id=s."workspaceId" AND w.kind='ORGANIZATION'
  WHERE s."workspaceKind"='ORGANIZATION' AND CASE p_job
   WHEN 'session_deletion' THEN s."discardedAt" IS NOT NULL
     AND (s."nextDeletionAttemptAt" IS NULL OR s."nextDeletionAttemptAt" <= CURRENT_TIMESTAMP)
   WHEN 'pace_reconciliation' THEN s."discardedAt" IS NULL
     AND s."paceReconciliationStatus" IN ('pending','processing','retry','waiting_for_evidence')
     AND (s."nextPaceReconciliationAt" IS NULL OR s."nextPaceReconciliationAt" <= CURRENT_TIMESTAMP)
   WHEN 'delivery_alignment' THEN s."discardedAt" IS NULL AND s."endedAt" IS NOT NULL
     AND s."deliveryAlignmentStatus" IN ('pending','processing','retry')
     AND (s."deliveryAlignmentNextAt" IS NULL OR s."deliveryAlignmentNextAt" <= CURRENT_TIMESTAMP)
   WHEN 'session_inactivity' THEN s."discardedAt" IS NULL AND s."endedAt" IS NULL
     AND s."startedAt" < CURRENT_TIMESTAMP - interval '23 hours'
   WHEN 'audio_enrichment' THEN s."discardedAt" IS NULL AND EXISTS (
     SELECT 1 FROM public."SessionMetrics" m WHERE m."sessionId"=s.id
       AND m."processingStatus"->>'audioEnrichmentStatus' IN ('retry','processing')
       AND COALESCE((m."processingStatus"->>'audioEnrichmentNextRetryAt')::timestamptz, '-infinity'::timestamptz) <= CURRENT_TIMESTAMP)
   WHEN 'learner_evaluation' THEN s."discardedAt" IS NULL AND EXISTS (
     SELECT 1 FROM public."InterviewRun" r
     JOIN public."InterviewAttempt" a ON a."runId"=r.id
     JOIN public."InterviewAnswerSnapshot" n ON n."attemptId"=a.id
     JOIN public."InterviewAssessment" x ON x."snapshotId"=n.id
     WHERE r."sessionId"=s.id AND (
       x.status='PENDING' OR (x.status='RUNNING' AND x."leaseUntil" < CURRENT_TIMESTAMP)))
   ELSE false END
  AND (p_job='session_deletion' OR (w.state='ACTIVE' AND EXISTS (SELECT 1 FROM public."WorkspaceMember" m
    WHERE m."workspaceId"=w.id AND m."userId"=s."userId" AND m.state='ACTIVE')))
  UNION
  -- Goals: assignments whose recovery marker is behind (a newer request, or no full verification in 24 hours).
  SELECT a."workspaceId", a."userId" FROM public."GoalAssignment" a
  JOIN public."Workspace" w ON w.id=a."workspaceId" AND w.kind='ORGANIZATION' AND w.state='ACTIVE'
  JOIN public."WorkspaceMember" m ON m."workspaceId"=a."workspaceId" AND m."userId"=a."userId" AND m.state='ACTIVE'
  WHERE p_job='goal_reconciliation' AND a."removedAt" IS NULL AND public.goal_feature_active(a."workspaceId")
   AND (a."reconcileGen" > a."reconciledGen" OR a."verifiedAt" IS NULL OR a."verifiedAt" < CURRENT_TIMESTAMP - interval '24 hours')
  UNION
  -- Goals: active learners with no assignment row (not even a removal tombstone) for an open auto-assign goal,
  -- including members with no sessions and no assignments at all.
  SELECT m."workspaceId", m."userId" FROM public."WorkspaceMember" m
  JOIN public."Workspace" w ON w.id=m."workspaceId" AND w.kind='ORGANIZATION' AND w.state='ACTIVE'
  WHERE p_job='goal_membership_sync' AND m.state='ACTIVE' AND m.role='LEARNER' AND public.goal_feature_active(m."workspaceId")
   AND EXISTS (SELECT 1 FROM public."Goal" g WHERE g."workspaceId"=m."workspaceId" AND g.source='admin' AND g.status='active'
     AND g."autoAssignNew" AND g."audienceMode" IN ('everyone','rule') AND (now() AT TIME ZONE g."timeZone")::date <= g."dueDate"
     AND (g."audienceMode"='everyone' OR public.goal_audience_matches(g.audience, m."enrollmentResponses", w."enrollmentSettings"->'fields'))
     AND NOT EXISTS (SELECT 1 FROM public."GoalAssignment" a WHERE a."goalId"=g.id AND a."userId"=m."userId"))
 ) d
 WHERE nullif(current_setting('app.workspace_id',true),'') IS NULL
  AND (p_after_workspace IS NULL OR (d."workspaceId", d."userId") > (p_after_workspace, COALESCE(p_after_user, '')))
 ORDER BY d."workspaceId", d."userId"
 LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
$$;

-- ---------------------------------------------------------------------------
-- Per-workspace entitlement: add 'goals' to the feature catalog constraint (no rows are created or enabled here).
-- ---------------------------------------------------------------------------
ALTER TABLE "WorkspaceFeature" DROP CONSTRAINT workspace_feature_catalog;
ALTER TABLE "WorkspaceFeature" ADD CONSTRAINT workspace_feature_catalog CHECK (
  feature IN ('coach','elevate','replay','interviews','prepare','progress_pulse','feedback','pro','ultra','audio_export','text_export','reprocess','goals'));

-- ---------------------------------------------------------------------------
-- Global kill switch, seeded off and hidden. Organizations additionally need the per-workspace entitlement.
-- ---------------------------------------------------------------------------
INSERT INTO "PlatformFeatureFlag" (feature,label,description,audience,hidden,disabled,enabled,"updatedAt")
VALUES ('goals','Goals · pilot','Practice goals for Elevate. Organizations also need the workspace goals entitlement; Personal needs an individual grant.','SELECTED_USERS',true,true,false,NOW())
ON CONFLICT (feature) DO NOTHING;
