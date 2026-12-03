-- Counts only: never grant managers SELECT on Preparation's private journey content.
CREATE FUNCTION public.workspace_prepare_usage(p_workspace text, p_from date, p_to date, p_timezone text)
RETURNS TABLE ("userId" text, day text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public SET row_security=off AS $$
  SELECT p."userId", to_char(((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE p_timezone)::date, 'YYYY-MM-DD')
  FROM public."Preparation" p
  WHERE public.workspace_manager_reads(p_workspace)
    AND p."workspaceId"=p_workspace AND p."workspaceKind"='ORGANIZATION'
    AND p_to >= p_from AND p_to-p_from < 90
    AND ((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE p_timezone)::date BETWEEN p_from AND p_to
    AND EXISTS (SELECT 1 FROM public."WorkspaceMember" m
      WHERE m."workspaceId"=p_workspace AND m."userId"=p."userId" AND m.role='LEARNER')
  ;
$$;
