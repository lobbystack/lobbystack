-- Numbers given out by city, which a carrier such as Zadarma names only when it
-- takes the order and charges for at once.
--
-- A carrier that writes a number's own digits as its id gives the same id to a
-- number it releases and later gives out again. Each released number keeps its
-- row and its claim as history, so a second business must be able to hold the
-- same id. phone_numbers keeps one live row per id, as its e164 index does, and
-- a claim's id becomes a plain index: the number's row is the one that must be
-- unique.

SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS public.phone_numbers_provider_id_unique;
CREATE UNIQUE INDEX IF NOT EXISTS phone_numbers_provider_id_unreclaimed_unique ON public.phone_numbers (provider_phone_id) WHERE status <> 'reclaimed';

ALTER TABLE public.onboarding_number_claim_events DROP CONSTRAINT IF EXISTS onboarding_number_claim_events_provider_phone_id_key;
DROP INDEX IF EXISTS public.onboarding_number_claim_events_provider_unique;
CREATE INDEX IF NOT EXISTS onboarding_number_claim_events_provider_idx ON public.onboarding_number_claim_events (provider_phone_id) WHERE provider_phone_id IS NOT NULL;

-- The deployment's cap on numbers given out by city in a day. It takes a lock
-- every city order takes, so two businesses ordering at once can't both pass
-- the last slot, and holds it until the caller's transaction ends. It counts
-- every business's claims, which row-level security hides from the caller, so
-- it runs as its owner, and only for the app's own role in a business's
-- transaction. True while the day's claims are fewer than daily_limit.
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
  FROM public.onboarding_number_claim_events
  WHERE selection_context ? 'city'
    AND reserved_at >= now() - interval '1 day';
  RETURN given < daily_limit;
END
$$;
REVOKE ALL ON FUNCTION app.reserve_number_order_slot(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reserve_number_order_slot(integer) TO lobbystack_app;
