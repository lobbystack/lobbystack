-- Whether a number the account already holds can go to a business that orders
-- by city. A city order lists the idle numbers it holds in the city, and two
-- businesses ordering there at once could both pick the same one. The order
-- takes the city-order lock before it lists them, which this takes too, so city
-- orders run one at a time from the listing until their claim commits. A number
-- is free when no business has it, as a live or pending number or as a claim
-- still in flight. Those rows are every business's, which row-level security
-- hides from the caller, so it runs as its owner, and only for the app's own
-- role in a business's transaction.

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION app.city_order_number_free(phone_e164 text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF session_user <> 'lobbystack_app' OR NULLIF(current_setting('app.business_id', true), '') IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('number-orders-by-city', 0));
  RETURN NOT EXISTS (
      SELECT 1 FROM public.phone_numbers
      WHERE e164 = phone_e164 AND status NOT IN ('reclaimed', 'released')
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.onboarding_number_claim_events
      WHERE requested_e164 = phone_e164 AND status IN ('reserved', 'provisioning')
    );
END
$$;
REVOKE ALL ON FUNCTION app.city_order_number_free(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.city_order_number_free(text) TO lobbystack_app;
