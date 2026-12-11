-- The worker read every business's number registrations every half hour. It
-- now schedules that read only for a business with a registration being
-- submitted or in review, which this lists for the dispatcher.
CREATE OR REPLACE FUNCTION app.list_open_number_registration_businesses()
RETURNS TABLE (business_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT DISTINCT r.business_id
  FROM public.number_registrations r
  WHERE r.status IN ('submitting', 'in_review')
    AND session_user = 'lobbystack_dispatcher'
    AND NULLIF(current_setting('app.actor_type', true), '') = 'dispatcher'
$$;

REVOKE ALL ON FUNCTION app.list_open_number_registration_businesses() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_open_number_registration_businesses() TO lobbystack_dispatcher;
