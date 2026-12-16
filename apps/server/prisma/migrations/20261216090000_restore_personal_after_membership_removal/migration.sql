BEGIN;
SET LOCAL row_security = off;

-- Membership changes for an identity serialize across organizations. The
-- trigger's fixed queries must see memberships hidden from a tenant's RLS role.
CREATE FUNCTION public.lock_membership_identity_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public SET row_security = off AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM id FROM public."User" WHERE id = OLD."userId" FOR NO KEY UPDATE;
    RETURN OLD;
  END IF;
  PERFORM id FROM public."User" WHERE id = NEW."userId" FOR NO KEY UPDATE;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.lock_membership_identity_access() FROM PUBLIC;
CREATE TRIGGER membership_identity_access_lock
BEFORE INSERT OR UPDATE OF state, "acceptedAt" OR DELETE ON public."WorkspaceMember"
FOR EACH ROW EXECUTE FUNCTION public.lock_membership_identity_access();

-- Joining an organization still restricts Personal access. Removing the last
-- accepted membership restores it; suspension alone never restores access.
CREATE OR REPLACE FUNCTION public.mark_accepted_member_tenant_only() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public SET row_security = off AS $$
DECLARE restored_user text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public."User" u SET "tenantOnly" = false
    WHERE u.id = OLD."userId" AND u."tenantOnly" AND NOT EXISTS (
      SELECT 1 FROM public."WorkspaceMember" m JOIN public."Workspace" w ON w.id = m."workspaceId"
      WHERE m."userId" = u.id AND m."acceptedAt" IS NOT NULL AND w.kind = 'ORGANIZATION'
    ) RETURNING u.id INTO restored_user;
    IF restored_user IS NOT NULL THEN
      INSERT INTO public."UserActivity" (id, "userId", action, metadata)
      VALUES ('personal-recovery-' || gen_random_uuid()::text, restored_user,
        'personal_access_restored_after_membership_removal',
        jsonb_build_object('reason', 'last_accepted_organization_membership_removed'));
    END IF;
    RETURN OLD;
  END IF;
  IF NEW."acceptedAt" IS NOT NULL AND EXISTS (
    SELECT 1 FROM public."Workspace" WHERE id = NEW."workspaceId" AND kind = 'ORGANIZATION'
  ) THEN
    UPDATE public."User" SET "tenantOnly" = true WHERE id = NEW."userId" AND NOT "tenantOnly";
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.mark_accepted_member_tenant_only() FROM PUBLIC;
DROP TRIGGER accepted_member_tenant_only ON public."WorkspaceMember";
CREATE TRIGGER accepted_member_tenant_only
AFTER INSERT OR UPDATE OF state, "acceptedAt" OR DELETE ON public."WorkspaceMember"
FOR EACH ROW EXECUTE FUNCTION public.mark_accepted_member_tenant_only();

-- Repair identities stranded by earlier removals. Retained Personal and tenant
-- history, account roles, Google identities and organization data are untouched.
WITH restored AS (
  UPDATE public."User" u SET "tenantOnly" = false WHERE u."tenantOnly" AND NOT EXISTS (
    SELECT 1 FROM public."WorkspaceMember" m JOIN public."Workspace" w ON w.id = m."workspaceId"
    WHERE m."userId" = u.id AND m."acceptedAt" IS NOT NULL AND w.kind = 'ORGANIZATION'
  ) RETURNING id
)
INSERT INTO public."UserActivity" (id, "userId", action, metadata)
SELECT 'personal-recovery-' || gen_random_uuid()::text, id,
  'personal_access_restored_after_membership_removal',
  jsonb_build_object('reason', 'orphaned_organization_only_account_repair') FROM restored;

COMMIT;
