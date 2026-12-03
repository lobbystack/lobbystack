-- The dashboard offers numbers in one country, and it used to read that
-- country from each request's browser time zone, so changing the device's
-- time zone between requests moved it. The country is now decided once. A
-- workspace's numbers come from its first-sighted country, kept on the
-- business, which its whole team shares. Each account keeps its own
-- first-sighted country on the user, and a request whose time zone is in
-- another country than the account's gets no number.
--
-- Every country an account, a workspace or a device has reported is kept too,
-- so a free trial goes only to one whose every sighting is its own country,
-- a trial country. A device is the keyed hash of the dashboard's device
-- cookie, so its sightings span the accounts that used it. Only two-letter
-- country codes are kept. An account's and a workspace's go with them; a
-- device's go 12 months after they were first seen.
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS number_country varchar(2), ADD COLUMN IF NOT EXISTS number_country_sighted_at timestamptz;
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS number_country varchar(2), ADD COLUMN IF NOT EXISTS number_country_sighted_at timestamptz;

CREATE TABLE IF NOT EXISTS public.number_country_sightings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
  business_id uuid REFERENCES public.businesses(id) ON DELETE CASCADE,
  device_hash text,
  country varchar(2) NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT number_country_sightings_one_subject CHECK (num_nonnulls(user_id, business_id, device_hash) = 1),
  CONSTRAINT number_country_sightings_country CHECK (country ~ '^[A-Z]{2}$')
);
CREATE UNIQUE INDEX IF NOT EXISTS number_country_sightings_user_unique ON public.number_country_sightings (user_id, country) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS number_country_sightings_business_unique ON public.number_country_sightings (business_id, country) WHERE business_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS number_country_sightings_device_unique ON public.number_country_sightings (device_hash, country) WHERE device_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS number_country_sightings_first_seen_idx ON public.number_country_sightings (first_seen_at);

-- No runtime role reads or writes the sightings: the definer functions below do.
ALTER TABLE public.number_country_sightings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.number_country_sightings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS number_country_sightings_none ON public.number_country_sightings;
CREATE POLICY number_country_sightings_none ON public.number_country_sightings USING (false) WITH CHECK (false);
REVOKE ALL ON public.number_country_sightings FROM PUBLIC;

-- The request's own user and workspace, as the transaction's RLS context set
-- them. A workspace the request names has to be the context's, with the user
-- on its team. Only lobbystack_app may call the functions that use this.
CREATE OR REPLACE FUNCTION app.assert_number_country_subjects(target_business_id uuid, target_user_id uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  IF target_user_id IS NULL
    OR target_user_id IS DISTINCT FROM NULLIF(current_setting('app.user_id', true), '')::uuid
    OR (target_business_id IS NOT NULL AND (target_business_id <> NULLIF(current_setting('app.business_id', true), '')::uuid OR NOT app.has_business_membership(target_business_id)))
  THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
END $$;
REVOKE ALL ON FUNCTION app.assert_number_country_subjects(uuid, uuid) FROM PUBLIC;

-- The account's first-sighted country, and for an account that has none yet,
-- the time zone of the oldest workspace it owns, which the dashboard set from
-- the browser when the account created it. A workspace someone was invited to
-- has its owner's time zone, so it doesn't count.
CREATE OR REPLACE FUNCTION app.user_number_country_sighting(target_user_id uuid)
RETURNS TABLE (number_country text, earliest_timezone text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  PERFORM app.assert_number_country_subjects(NULL, target_user_id);
  RETURN QUERY
    SELECT u.number_country::text,
      (SELECT b.timezone::text FROM public.business_memberships m JOIN public.businesses b ON b.id = m.business_id WHERE m.user_id = target_user_id AND m.role = 'business_owner' ORDER BY b.created_at, b.id LIMIT 1)
    FROM public.users u WHERE u.id = target_user_id;
END $$;
REVOKE ALL ON FUNCTION app.user_number_country_sighting(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.user_number_country_sighting(uuid) TO lobbystack_app;

-- Records the account's first-sighted country once, and returns the one it
-- holds, which a later call can't change.
CREATE OR REPLACE FUNCTION app.record_user_number_country(target_user_id uuid, sighted_country text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE kept text;
BEGIN
  PERFORM app.assert_number_country_subjects(NULL, target_user_id);
  IF sighted_country !~ '^[A-Z]{2}$' THEN RAISE EXCEPTION 'invalid_country' USING ERRCODE = '22023'; END IF;
  UPDATE public.users SET number_country = sighted_country, number_country_sighted_at = now() WHERE id = target_user_id AND number_country IS NULL;
  SELECT number_country INTO kept FROM public.users WHERE id = target_user_id;
  RETURN kept;
END $$;
REVOKE ALL ON FUNCTION app.record_user_number_country(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_user_number_country(uuid, text) TO lobbystack_app;

-- Records the workspace's first-sighted country once, the one its numbers
-- come from for its whole team, and returns the one it holds, which a later
-- call can't change. A NULL country only reads it.
CREATE OR REPLACE FUNCTION app.record_business_number_country(target_business_id uuid, target_user_id uuid, sighted_country text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE kept text;
BEGIN
  IF target_business_id IS NULL THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM app.assert_number_country_subjects(target_business_id, target_user_id);
  IF sighted_country IS NOT NULL AND sighted_country !~ '^[A-Z]{2}$' THEN RAISE EXCEPTION 'invalid_country' USING ERRCODE = '22023'; END IF;
  IF sighted_country IS NOT NULL THEN
    UPDATE public.businesses SET number_country = sighted_country, number_country_sighted_at = now() WHERE id = target_business_id AND number_country IS NULL;
  END IF;
  SELECT number_country INTO kept FROM public.businesses WHERE id = target_business_id;
  RETURN kept;
END $$;
REVOKE ALL ON FUNCTION app.record_business_number_country(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_business_number_country(uuid, uuid, text) TO lobbystack_app;

-- Records that the account, the workspace and the device each reported this
-- country. Pass NULL for a subject to leave it out; the user may be left out
-- only for the session's own workspace.
CREATE OR REPLACE FUNCTION app.record_number_country_sighting(target_business_id uuid, target_user_id uuid, request_device_hash text, sighted_country text, include_user boolean)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  PERFORM app.assert_number_country_subjects(target_business_id, target_user_id);
  IF sighted_country IS NULL OR sighted_country !~ '^[A-Z]{2}$' THEN RAISE EXCEPTION 'invalid_country' USING ERRCODE = '22023'; END IF;
  IF include_user THEN INSERT INTO public.number_country_sightings (user_id, country) VALUES (target_user_id, sighted_country) ON CONFLICT DO NOTHING; END IF;
  IF target_business_id IS NOT NULL THEN INSERT INTO public.number_country_sightings (business_id, country) VALUES (target_business_id, sighted_country) ON CONFLICT DO NOTHING; END IF;
  IF request_device_hash IS NOT NULL THEN INSERT INTO public.number_country_sightings (device_hash, country) VALUES (request_device_hash, sighted_country) ON CONFLICT DO NOTHING; END IF;
END $$;
REVOKE ALL ON FUNCTION app.record_number_country_sighting(uuid, uuid, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_number_country_sighting(uuid, uuid, text, text, boolean) TO lobbystack_app;

-- Every country the account, the workspace or the device ever reported.
CREATE OR REPLACE FUNCTION app.number_country_sightings(target_business_id uuid, target_user_id uuid, request_device_hash text)
RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  PERFORM app.assert_number_country_subjects(target_business_id, target_user_id);
  RETURN COALESCE((SELECT array_agg(DISTINCT country::text ORDER BY country::text) FROM public.number_country_sightings
    WHERE user_id = target_user_id OR (target_business_id IS NOT NULL AND business_id = target_business_id) OR (request_device_hash IS NOT NULL AND device_hash = request_device_hash)), ARRAY[]::text[]);
END $$;
REVOKE ALL ON FUNCTION app.number_country_sightings(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.number_country_sightings(uuid, uuid, text) TO lobbystack_app;

-- The worker's hourly sweep of the trial marks (migration 0230) now also
-- deletes a device's sightings 12 months after they were first seen.
CREATE OR REPLACE FUNCTION app.prune_number_trial_marks(p_now timestamptz)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE deleted integer;
BEGIN
  -- Inside SECURITY DEFINER current_user is the owner, so read the caller's setting.
  IF COALESCE(NULLIF(current_setting('app.actor_type', true), ''), 'none') <> 'worker' THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  UPDATE public.number_trial_marks SET ip_hash = NULL, device_hash = NULL WHERE created_at < p_now - interval '31 days' AND (ip_hash IS NOT NULL OR device_hash IS NOT NULL);
  DELETE FROM public.number_trial_marks WHERE created_at < p_now - interval '12 months';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  DELETE FROM public.number_country_sightings WHERE device_hash IS NOT NULL AND first_seen_at < p_now - interval '12 months';
  RETURN deleted;
END $$;
