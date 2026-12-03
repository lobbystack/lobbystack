-- Keyed trial marks. A trial's mark holds an unsalted SHA-256 of its
-- claimer's email and verified phone (app.number_trial_mark_hash), and a dump
-- of the table reverses a phone number in minutes. The admin now also passes
-- an HMAC-SHA-256 of each value under NUMBER_TRIAL_MARK_SECRET, which the
-- database never sees: number_trials keeps the keys, the trigger copies them
-- to the mark, and the checks match a mark by its unsalted hash or by its key.
-- A NULL key matches nothing, so an admin without the secret, or one from the
-- previous release calling the old arities below, works exactly as before.
-- New marks keep the unsalted hash too while the previous admin may still be
-- running; a later migration can drop it.
ALTER TABLE public.number_trials
  ADD COLUMN IF NOT EXISTS user_key text,
  ADD COLUMN IF NOT EXISTS phone_key text,
  ADD COLUMN IF NOT EXISTS key_version smallint;
ALTER TABLE public.number_trial_marks
  ADD COLUMN IF NOT EXISTS user_key text,
  ADD COLUMN IF NOT EXISTS phone_key text,
  ADD COLUMN IF NOT EXISTS key_version smallint;
CREATE INDEX IF NOT EXISTS number_trial_marks_user_key_idx ON public.number_trial_marks (user_key);
CREATE INDEX IF NOT EXISTS number_trial_marks_phone_key_idx ON public.number_trial_marks (phone_key);

-- Every trial row, however it's claimed, leaves its mark with the keys its
-- claim passed, and a purchase that fails clears it.
CREATE OR REPLACE FUNCTION app.mark_number_trial()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.number_trial_marks(trial_id, user_hash, phone_hash, ip_hash, device_hash, user_key, phone_key, key_version, failed, created_at)
    SELECT NEW.id, app.number_trial_mark_hash('user', COALESCE(u.normalized_email, NEW.user_id::text)), app.number_trial_mark_hash('phone', NEW.verified_phone), NEW.ip_hash, NEW.device_hash,
      NEW.user_key, NEW.phone_key, CASE WHEN NEW.user_key IS NULL AND NEW.phone_key IS NULL THEN NULL ELSE NEW.key_version END, NEW.status = 'failed', NEW.created_at
    FROM (SELECT 1) AS one LEFT JOIN public.users u ON u.id = NEW.user_id
    ON CONFLICT (trial_id) DO NOTHING;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    UPDATE public.number_trial_marks SET failed = NEW.status = 'failed' WHERE trial_id = NEW.id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.mark_number_trial() FROM PUBLIC;

-- app.reserve_trial_number_claim as migration 0238 left it, with the keys of
-- the claimer's email and verified phone, as a new overload. The admin
-- computes them from the users row it reads in the same transaction; the
-- phone's key is of the offer's verified phone, which this function requires
-- to be the claimer's.
CREATE OR REPLACE FUNCTION app.reserve_trial_number_claim(target_business_id uuid, target_user_id uuid, target_e164 text, selection jsonb, token_hash text, request_key text, request_ip_hash text, request_device_hash text, request_browser_timezone text, mark_key_version smallint, mark_user_key text, mark_phone_key text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE new_claim_id uuid; business_row public.businesses%ROWTYPE; user_phone text; user_phone_verified_at timestamptz; user_email_verified boolean; user_email text; partner_member_claim boolean;
BEGIN
  IF session_user <> 'lobbystack_app' OR target_user_id <> NULLIF(current_setting('app.user_id', true), '')::uuid OR target_business_id <> NULLIF(current_setting('app.business_id', true), '')::uuid OR NOT app.has_business_membership(target_business_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  -- An empty key is no key, and a version without a key records nothing.
  mark_user_key := NULLIF(btrim(mark_user_key), '');
  mark_phone_key := NULLIF(btrim(mark_phone_key), '');
  IF mark_user_key IS NULL AND mark_phone_key IS NULL THEN mark_key_version := NULL; END IF;
  partner_member_claim := NOT app.has_team_membership(target_business_id);
  PERFORM pg_advisory_xact_lock(hashtextextended('phone-claim:' || target_business_id::text, 0));
  -- The once-per-user, per-phone and per-network checks below read other businesses' trials,
  -- so trial claims take turns: two workspaces claiming at once can't both pass them.
  PERFORM pg_advisory_xact_lock(hashtextextended('number-trial-claims', 0));
  SELECT id INTO new_claim_id FROM public.onboarding_number_claim_events WHERE business_id = target_business_id AND idempotency_key = request_key;
  IF new_claim_id IS NOT NULL THEN RETURN new_claim_id; END IF;
  UPDATE public.onboarding_number_claim_events SET status = 'failed', completed_at = now(), last_error = CASE WHEN status = 'reserved' THEN 'Number claim reservation expired.' ELSE 'Number provisioning stalled.' END, updated_at = now()
    WHERE business_id = target_business_id AND purpose = 'onboarding'
      AND ((status = 'reserved' AND reserved_at <= now() - interval '15 minutes') OR (status = 'provisioning' AND updated_at <= now() - interval '30 minutes'));
  UPDATE public.number_trials SET status = 'failed', updated_at = now()
    WHERE business_id = target_business_id AND status = 'reserved'
      AND claim_id IN (SELECT id FROM public.onboarding_number_claim_events WHERE business_id = target_business_id AND status = 'failed');
  IF EXISTS (SELECT 1 FROM public.onboarding_number_claim_events WHERE business_id = target_business_id AND purpose = 'onboarding' AND status IN ('reserved','provisioning')) THEN RAISE EXCEPTION 'number_claim_in_progress' USING ERRCODE = 'P0001'; END IF;
  SELECT * INTO business_row FROM public.businesses WHERE id = target_business_id;
  IF business_row.onboarding_stage NOT IN ('phone_number','goal','attribution','meet','complete') THEN RAISE EXCEPTION 'invalid_onboarding_stage' USING ERRCODE = 'P0001'; END IF;
  IF business_row.deployment_mode <> 'cloud' THEN RAISE EXCEPTION 'trial_not_available' USING ERRCODE = 'P0001'; END IF;
  IF EXISTS (SELECT 1 FROM public.phone_numbers WHERE business_id = target_business_id AND status IN ('active','provisioning')) THEN RAISE EXCEPTION 'business_number_exists' USING ERRCODE = 'P0001'; END IF;
  -- A partner's business pays its partner, so its own entitlement never makes the trial unneeded: the check on the claim decides whether its partner still has one.
  IF business_row.partner_id IS NULL AND app.has_live_entitlement(target_business_id) THEN RAISE EXCEPTION 'trial_not_needed' USING ERRCODE = 'P0001'; END IF;
  SELECT phone, phone_verified_at, email_verified, normalized_email INTO user_phone, user_phone_verified_at, user_email_verified, user_email FROM public.users WHERE id = target_user_id;
  IF user_email_verified IS NOT TRUE THEN RAISE EXCEPTION 'email_verification_required' USING ERRCODE = 'P0001'; END IF;
  -- Every trial needs the claimer's verified phone, the one the offer carries.
  IF user_phone IS NULL OR user_phone_verified_at IS NULL OR user_phone <> COALESCE(selection->>'verifiedPhone', '') THEN
    RAISE EXCEPTION 'phone_verification_required' USING ERRCODE = 'P0001';
  END IF;
  -- The host's trial needs that phone verified at the phone step in this
  -- workspace, where the lookup called it a mobile, from the number's country.
  -- A phone verified only for SMS alerts had no lookup.
  IF business_row.partner_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.onboarding_phone_verifications
    WHERE business_id = target_business_id AND user_id = target_user_id AND phone_e164 = user_phone AND status = 'approved'
      AND line_type = 'mobile' AND upper(country_code) = upper(COALESCE(selection->>'countryCode', ''))
  ) THEN RAISE EXCEPTION 'phone_verification_required' USING ERRCODE = 'P0001'; END IF;
  -- The kept marks count trials whose workspace or account was deleted since,
  -- by their unsalted hash or by their key.
  IF EXISTS (SELECT 1 FROM public.number_trials WHERE status <> 'failed' AND (business_id = target_business_id OR user_id = target_user_id OR verified_phone = user_phone))
    OR EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND (user_hash = app.number_trial_mark_hash('user', user_email) OR phone_hash = app.number_trial_mark_hash('phone', user_phone)))
    OR (mark_user_key IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND user_key = mark_user_key))
    OR (mark_phone_key IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND phone_key = mark_phone_key))
  THEN RAISE EXCEPTION 'trial_already_used' USING ERRCODE = 'P0001'; END IF;
  IF request_ip_hash IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND ip_hash = request_ip_hash AND created_at >= now() - interval '30 days') THEN RAISE EXCEPTION 'trial_ip_limited' USING ERRCODE = 'P0001'; END IF;
  -- Every trial is once per device in 30 days.
  IF request_device_hash IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND device_hash = request_device_hash AND created_at >= now() - interval '30 days') THEN RAISE EXCEPTION 'trial_device_limited' USING ERRCODE = 'P0001'; END IF;
  IF NOT partner_member_claim AND (SELECT count(*) FROM public.onboarding_number_claim_events WHERE user_id = target_user_id AND NOT by_partner_member AND reserved_at >= now() - interval '1 hour') >= 3 THEN RAISE EXCEPTION 'number_claim_rate_limited' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO public.onboarding_number_claim_events(business_id,user_id,requested_e164,selection_context,claim_token_hash,idempotency_key,status,by_partner_member) VALUES(target_business_id,target_user_id,target_e164,selection,token_hash,request_key,'reserved',partner_member_claim) RETURNING id INTO new_claim_id;
  INSERT INTO public.number_trials(business_id,user_id,claim_id,verified_phone,ip_hash,device_hash,browser_timezone,user_key,phone_key,key_version,status) VALUES(target_business_id,target_user_id,new_claim_id,user_phone,request_ip_hash,request_device_hash,left(request_browser_timezone, 64),mark_user_key,mark_phone_key,mark_key_version,'reserved');
  UPDATE public.businesses SET onboarding_stage = CASE WHEN onboarding_stage IN ('goal','attribution','meet','complete') THEN onboarding_stage ELSE 'phone_number_claiming' END, updated_at = now() WHERE id = target_business_id;
  RETURN new_claim_id;
END $$;
REVOKE ALL ON FUNCTION app.reserve_trial_number_claim(uuid, uuid, text, jsonb, text, text, text, text, text, smallint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reserve_trial_number_claim(uuid, uuid, text, jsonb, text, text, text, text, text, smallint, text, text) TO lobbystack_app;

-- A release runs its migrations before it deploys the new admin, so the
-- previous admin keeps claiming with the 9-argument call for a few minutes,
-- and the 7-argument wrapper from migration 0229 calls this one. Both now
-- claim without keys, which checks and writes the unsalted hashes alone.
CREATE OR REPLACE FUNCTION app.reserve_trial_number_claim(target_business_id uuid, target_user_id uuid, target_e164 text, selection jsonb, token_hash text, request_key text, request_ip_hash text, request_device_hash text, request_browser_timezone text)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
  SELECT app.reserve_trial_number_claim(target_business_id, target_user_id, target_e164, selection, token_hash, request_key, request_ip_hash, request_device_hash, request_browser_timezone, NULL::smallint, NULL::text, NULL::text)
$$;
REVOKE ALL ON FUNCTION app.reserve_trial_number_claim(uuid, uuid, text, jsonb, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reserve_trial_number_claim(uuid, uuid, text, jsonb, text, text, text, text, text) TO lobbystack_app;

-- Whether a phone already backed a free trial, in any workspace, including
-- one deleted since, by its unsalted hash or by its key.
CREATE OR REPLACE FUNCTION app.number_trial_phone_used(target_business_id uuid, target_user_id uuid, target_phone text, target_phone_key text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  IF session_user <> 'lobbystack_app' OR target_user_id <> NULLIF(current_setting('app.user_id', true), '')::uuid OR target_business_id <> NULLIF(current_setting('app.business_id', true), '')::uuid OR NOT app.has_business_membership(target_business_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  IF target_phone IS NULL OR target_phone = '' THEN RETURN false; END IF;
  target_phone_key := NULLIF(btrim(target_phone_key), '');
  RETURN EXISTS (SELECT 1 FROM public.number_trials WHERE status <> 'failed' AND verified_phone = target_phone)
    OR EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND phone_hash = app.number_trial_mark_hash('phone', target_phone))
    OR (target_phone_key IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND phone_key = target_phone_key));
END $$;
REVOKE ALL ON FUNCTION app.number_trial_phone_used(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.number_trial_phone_used(uuid, uuid, text, text) TO lobbystack_app;

-- The previous admin's call, without a key.
CREATE OR REPLACE FUNCTION app.number_trial_phone_used(target_business_id uuid, target_user_id uuid, target_phone text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
  SELECT app.number_trial_phone_used(target_business_id, target_user_id, target_phone, NULL::text)
$$;
REVOKE ALL ON FUNCTION app.number_trial_phone_used(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.number_trial_phone_used(uuid, uuid, text) TO lobbystack_app;

-- The number step's pre-check, as migration 0230 left it, reading the marks by
-- their keys too. The admin computes the keys from the users row it reads in
-- the same transaction, the phone's only while it's verified.
CREATE OR REPLACE FUNCTION app.number_trial_used(target_business_id uuid, target_user_id uuid, target_user_key text, target_phone_key text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE user_row public.users%ROWTYPE;
BEGIN
  IF session_user <> 'lobbystack_app' OR target_user_id <> NULLIF(current_setting('app.user_id', true), '')::uuid OR target_business_id <> NULLIF(current_setting('app.business_id', true), '')::uuid OR NOT app.has_business_membership(target_business_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  target_user_key := NULLIF(btrim(target_user_key), '');
  target_phone_key := NULLIF(btrim(target_phone_key), '');
  SELECT * INTO user_row FROM public.users WHERE id = target_user_id;
  RETURN EXISTS (SELECT 1 FROM public.number_trials WHERE status <> 'failed' AND (business_id = target_business_id OR user_id = target_user_id OR verified_phone = (CASE WHEN user_row.phone_verified_at IS NOT NULL THEN user_row.phone END)))
    OR EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND (user_hash = app.number_trial_mark_hash('user', user_row.normalized_email) OR (user_row.phone_verified_at IS NOT NULL AND phone_hash = app.number_trial_mark_hash('phone', user_row.phone))))
    OR (target_user_key IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND user_key = target_user_key))
    OR (target_phone_key IS NOT NULL AND user_row.phone_verified_at IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND phone_key = target_phone_key));
END $$;
REVOKE ALL ON FUNCTION app.number_trial_used(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.number_trial_used(uuid, uuid, text, text) TO lobbystack_app;

-- The previous admin's call, without keys.
CREATE OR REPLACE FUNCTION app.number_trial_used(target_business_id uuid, target_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
  SELECT app.number_trial_used(target_business_id, target_user_id, NULL::text, NULL::text)
$$;
REVOKE ALL ON FUNCTION app.number_trial_used(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.number_trial_used(uuid, uuid) TO lobbystack_app;

-- The worker's hourly sweep, as migration 0238 left it. The email's key goes
-- with its hash after 12 months, and a mark with a phone, by hash or key,
-- stays 36 months.
CREATE OR REPLACE FUNCTION app.prune_number_trial_marks(p_now timestamptz)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE deleted integer;
BEGIN
  -- Inside SECURITY DEFINER current_user is the owner, so read the caller's setting.
  IF COALESCE(NULLIF(current_setting('app.actor_type', true), ''), 'none') <> 'worker' THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  UPDATE public.number_trial_marks SET ip_hash = NULL, device_hash = NULL WHERE created_at < p_now - interval '31 days' AND (ip_hash IS NOT NULL OR device_hash IS NOT NULL);
  UPDATE public.number_trial_marks SET user_hash = NULL, user_key = NULL WHERE created_at < p_now - interval '12 months' AND (user_hash IS NOT NULL OR user_key IS NOT NULL);
  DELETE FROM public.number_trial_marks
    WHERE (phone_hash IS NULL AND phone_key IS NULL AND created_at < p_now - interval '12 months')
      OR created_at < p_now - interval '36 months';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  DELETE FROM public.number_country_sightings WHERE device_hash IS NOT NULL AND first_seen_at < p_now - interval '12 months';
  RETURN deleted;
END $$;
REVOKE ALL ON FUNCTION app.prune_number_trial_marks(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.prune_number_trial_marks(timestamptz) TO lobbystack_worker;
