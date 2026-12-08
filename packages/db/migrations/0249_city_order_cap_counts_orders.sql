-- The daily cap on numbers given out by city counts only numbers the carrier
-- was asked to order. A number the account already held doesn't count: such a
-- number has an earlier claim, from the business that held it before. A failed
-- claim still counts. A city claim is written only once the carrier has
-- accepted the order and charged for it, so a failed one is a paid order too.

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION app.reserve_number_order_slot(daily_limit integer)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  given integer;
BEGIN
  IF session_user <> 'lobbystack_app' OR NULLIF(current_setting('app.business_id', true), '') IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('number-orders-by-city', 0));
  SELECT count(*) INTO given
  FROM public.onboarding_number_claim_events claim
  WHERE claim.selection_context ? 'city'
    AND claim.reserved_at >= now() - interval '1 day'
    AND NOT EXISTS (
      SELECT 1
      FROM public.onboarding_number_claim_events earlier
      WHERE earlier.requested_e164 = claim.requested_e164
        AND earlier.reserved_at < claim.reserved_at
    );
  RETURN given < daily_limit;
END
$$;
REVOKE ALL ON FUNCTION app.reserve_number_order_slot(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reserve_number_order_slot(integer) TO lobbystack_app;
