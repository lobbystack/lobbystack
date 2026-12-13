-- Three follow-ups to the free trial marks (migrations 0229 to 0239).

-- Every admin since migration 0229 calls the 9- or 12-argument function, so
-- the 7-argument wrapper 0229 kept for the release before it goes.
DROP FUNCTION IF EXISTS app.reserve_trial_number_claim(uuid, uuid, text, jsonb, text, text, text);

-- A value of only spaces is no value, as an empty one isn't: it hashed to a
-- mark that matched every other value of only spaces.
CREATE OR REPLACE FUNCTION app.number_trial_mark_hash(kind text, value text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN NULLIF(btrim(value), '') IS NULL THEN NULL ELSE encode(sha256(convert_to('number-trial-' || kind || ':' || lower(btrim(value)), 'UTF8')), 'hex') END
$$;
REVOKE ALL ON FUNCTION app.number_trial_mark_hash(text, text) FROM PUBLIC;

-- The worker's hourly sweep, as migration 0239 left it. A failed trial's mark
-- counts for nothing, since every check skips it, so it goes after a day
-- rather than keeping its email for 12 months.
CREATE OR REPLACE FUNCTION app.prune_number_trial_marks(p_now timestamptz)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE deleted integer;
BEGIN
  -- Inside SECURITY DEFINER current_user is the owner, so read the caller's setting.
  IF COALESCE(NULLIF(current_setting('app.actor_type', true), ''), 'none') <> 'worker' THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  UPDATE public.number_trial_marks SET ip_hash = NULL, device_hash = NULL WHERE created_at < p_now - interval '31 days' AND (ip_hash IS NOT NULL OR device_hash IS NOT NULL);
  UPDATE public.number_trial_marks SET user_hash = NULL, user_key = NULL WHERE created_at < p_now - interval '12 months' AND (user_hash IS NOT NULL OR user_key IS NOT NULL);
  DELETE FROM public.number_trial_marks
    WHERE (failed AND created_at < p_now - interval '1 day')
      OR (phone_hash IS NULL AND phone_key IS NULL AND created_at < p_now - interval '12 months')
      OR created_at < p_now - interval '36 months';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  DELETE FROM public.number_country_sightings WHERE device_hash IS NOT NULL AND first_seen_at < p_now - interval '12 months';
  RETURN deleted;
END $$;
REVOKE ALL ON FUNCTION app.prune_number_trial_marks(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.prune_number_trial_marks(timestamptz) TO lobbystack_worker;
