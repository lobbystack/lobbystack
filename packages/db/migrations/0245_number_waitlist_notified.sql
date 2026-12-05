-- Owners on the number waitlist hear once when numbers open in their country.
-- notified_at records when the worker queued that email, so it goes out once.
-- Null means not yet. Adding a nullable column without a default changes only
-- the catalog, and the table's row-level security stays as it is.

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.number_waitlist ADD COLUMN IF NOT EXISTS notified_at timestamptz;

-- The owners already waiting on Australia and New Zealand were notified by hand before this job existed.
UPDATE public.number_waitlist SET notified_at = now() WHERE notified_at IS NULL AND country_code IN ('AU', 'NZ');

-- The waitlist entries of the business bound to the calling worker
-- transaction that still wait for their email, with the person who joined.
-- Row-level security hides users from the worker, so this reads them for it,
-- and only for a person who is still an active owner or admin of the business.
CREATE OR REPLACE FUNCTION app.pending_number_waitlist_contacts(target_business_id uuid)
RETURNS TABLE(waitlist_id uuid, country_code text, email text, name text, preferred_locale text, unsubscribed boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT w.id, w.country_code::text, u.email, u.name, u.preferred_locale::text, u.marketing_emails_unsubscribed_at IS NOT NULL
  FROM public.number_waitlist w
  JOIN public.business_memberships m ON m.business_id = w.business_id AND m.user_id = w.user_id AND m.status = 'active' AND m.role IN ('business_owner', 'business_admin')
  JOIN public.users u ON u.id = w.user_id
  WHERE session_user = 'lobbystack_worker'
    AND NULLIF(current_setting('app.actor_type', true), '') = 'worker'
    AND target_business_id = NULLIF(current_setting('app.business_id', true), '')::uuid
    AND w.business_id = target_business_id
    AND w.notified_at IS NULL
  ORDER BY w.created_at
$$;
REVOKE ALL ON FUNCTION app.pending_number_waitlist_contacts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pending_number_waitlist_contacts(uuid) TO lobbystack_worker;
