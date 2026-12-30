-- Let partner-managed businesses register with carriers for numbers in
-- regulated countries (migration 0242 and 0243). A partner's business never
-- uses the host's free trial or the direct extra numbers add-on: its partner's
-- tier (migrations 0147 and 0261) decides whether it can hold the number, and
-- partner_number_charges bills numbers past the tier's included ones.

SET LOCAL lock_timeout = '5s';

-- Same claim reservation as 0243, with partner-managed businesses kept off
-- the host's free trial path, gated on live entitlement on the cloud, and
-- partner-member registrations marked with by_partner_member so they count
-- against the partner's quotas rather than the member's personal cap.
-- The onboarding_number_claim_events_partner_before_insert trigger (0261)
-- checks partner tier billing, included/paid tier standing, and partner quotas.
CREATE OR REPLACE FUNCTION app.reserve_registered_number_claim(target_business_id uuid, target_registration_id uuid, target_e164 text, selection jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE registration public.number_registrations%ROWTYPE; business_row public.businesses%ROWTYPE; new_claim_id uuid; request_key text; is_trial boolean; partner_member_claim boolean;
  user_phone text; user_phone_verified_at timestamptz; user_email_verified boolean; user_email text; mark_user_key text; mark_phone_key text; mark_key_version smallint;
BEGIN
  IF NULLIF(current_setting('app.actor_type', true), '') IS DISTINCT FROM 'worker'
    OR target_business_id IS DISTINCT FROM NULLIF(current_setting('app.business_id', true), '')::uuid THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('phone-claim:' || target_business_id::text, 0));
  SELECT * INTO registration FROM public.number_registrations WHERE id = target_registration_id AND business_id = target_business_id FOR UPDATE;
  IF NOT FOUND OR registration.status <> 'approved' OR registration.claim_id IS NOT NULL OR registration.created_by IS NULL THEN RAISE EXCEPTION 'number_registration_unavailable' USING ERRCODE = 'P0001'; END IF;
  -- The registration holds its claim, so a retried job finds none to make. A purchase that failed frees it, and the next claim gets a key of its own.
  request_key := 'registration:' || target_registration_id::text || ':' || (SELECT count(*) FROM public.onboarding_number_claim_events WHERE business_id = target_business_id AND idempotency_key LIKE 'registration:' || target_registration_id::text || ':%')::text;
  SELECT * INTO business_row FROM public.businesses WHERE id = target_business_id;
  IF EXISTS (SELECT 1 FROM public.phone_numbers WHERE business_id = target_business_id AND status IN ('active','provisioning')) THEN RAISE EXCEPTION 'business_number_exists' USING ERRCODE = 'P0001'; END IF;
  IF EXISTS (SELECT 1 FROM public.onboarding_number_claim_events WHERE business_id = target_business_id AND purpose = 'onboarding' AND status IN ('reserved','provisioning')) THEN RAISE EXCEPTION 'number_claim_in_progress' USING ERRCODE = 'P0001'; END IF;
  IF business_row.partner_id IS NOT NULL AND business_row.deployment_mode = 'cloud' AND NOT app.has_live_entitlement(target_business_id) THEN
    RAISE EXCEPTION 'partner_numbers_unavailable' USING ERRCODE = 'P0001';
  END IF;
  partner_member_claim := business_row.partner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.business_memberships membership
    WHERE membership.business_id = target_business_id
      AND membership.user_id = registration.created_by
      AND membership.status = 'active'
  );
  mark_user_key := NULLIF(btrim(registration.trial_user_key), '');
  mark_phone_key := NULLIF(btrim(registration.trial_phone_key), '');
  mark_key_version := CASE WHEN mark_user_key IS NULL AND mark_phone_key IS NULL THEN NULL ELSE registration.trial_key_version END;
  is_trial := business_row.partner_id IS NULL AND business_row.deployment_mode = 'cloud' AND NOT app.has_live_entitlement(target_business_id);
  IF is_trial THEN
    IF NOT registration.trial THEN RAISE EXCEPTION 'dedicated_number_requires_paid_plan' USING ERRCODE = 'P0001'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('number-trial-claims', 0));
    SELECT phone, phone_verified_at, email_verified, normalized_email INTO user_phone, user_phone_verified_at, user_email_verified, user_email FROM public.users WHERE id = registration.created_by;
    IF user_email_verified IS NOT TRUE THEN RAISE EXCEPTION 'email_verification_required' USING ERRCODE = 'P0001'; END IF;
    IF user_phone IS NULL OR user_phone_verified_at IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.onboarding_phone_verifications
      WHERE business_id = target_business_id AND user_id = registration.created_by AND phone_e164 = user_phone AND status = 'approved'
        AND line_type = 'mobile' AND upper(country_code) = upper(registration.country_code)
    ) THEN RAISE EXCEPTION 'phone_verification_required' USING ERRCODE = 'P0001'; END IF;
    IF EXISTS (SELECT 1 FROM public.number_trials WHERE status <> 'failed' AND (business_id = target_business_id OR user_id = registration.created_by OR verified_phone = user_phone))
      OR EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND (user_hash = app.number_trial_mark_hash('user', user_email) OR phone_hash = app.number_trial_mark_hash('phone', user_phone)))
      OR (mark_user_key IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND user_key = mark_user_key))
      OR (mark_phone_key IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND phone_key = mark_phone_key))
    THEN RAISE EXCEPTION 'trial_already_used' USING ERRCODE = 'P0001'; END IF;
    IF registration.trial_device_hash IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND device_hash = registration.trial_device_hash AND created_at >= now() - interval '30 days') THEN RAISE EXCEPTION 'trial_device_limited' USING ERRCODE = 'P0001'; END IF;
  END IF;
  INSERT INTO public.onboarding_number_claim_events(business_id, user_id, purpose, requested_e164, selection_context, claim_token_hash, idempotency_key, status, by_partner_member)
    VALUES (target_business_id, registration.created_by, 'onboarding', target_e164, selection || jsonb_build_object('trial', is_trial) || CASE WHEN is_trial THEN jsonb_build_object('verifiedPhone', user_phone) ELSE '{}'::jsonb END, request_key, request_key, 'reserved', partner_member_claim)
    RETURNING id INTO new_claim_id;
  IF is_trial THEN
    INSERT INTO public.number_trials(business_id, user_id, claim_id, verified_phone, device_hash, browser_timezone, user_key, phone_key, key_version, status)
      VALUES (target_business_id, registration.created_by, new_claim_id, user_phone, registration.trial_device_hash, left(registration.trial_browser_timezone, 64), mark_user_key, mark_phone_key, mark_key_version, 'reserved');
  END IF;
  UPDATE public.number_registrations SET claim_id = new_claim_id, updated_at = now() WHERE id = registration.id;
  RETURN new_claim_id;
END $$;
REVOKE ALL ON FUNCTION app.reserve_registered_number_claim(uuid, uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reserve_registered_number_claim(uuid, uuid, text, jsonb) TO lobbystack_worker;

-- Direct cloud businesses bill registered numbers through business_number_charges
-- (the extra numbers add-on). Partner businesses bill through partner_number_charges
-- under their partner's tier instead, so skip them here.
CREATE OR REPLACE FUNCTION app.start_registered_number_charge(target_business_id uuid, target_phone_number_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE claim public.onboarding_number_claim_events%ROWTYPE; v_price integer; v_country text; inserted_id uuid;
BEGIN
  IF NULLIF(current_setting('app.actor_type', true), '') IS DISTINCT FROM 'worker'
    OR target_business_id IS DISTINCT FROM NULLIF(current_setting('app.business_id', true), '')::uuid THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.businesses WHERE id = target_business_id AND deployment_mode = 'cloud' AND partner_id IS NULL) THEN RETURN false; END IF;
  SELECT * INTO claim FROM public.onboarding_number_claim_events
    WHERE business_id = target_business_id AND phone_number_id = target_phone_number_id AND selection_context ? 'registrationId'
    ORDER BY reserved_at DESC LIMIT 1;
  IF NOT FOUND OR jsonb_typeof(claim.selection_context->'monthlyPriceCents') <> 'number' THEN RETURN false; END IF;
  v_price := (claim.selection_context->>'monthlyPriceCents')::integer;
  v_country := upper(COALESCE(claim.selection_context->>'countryCode', ''));
  IF v_price < 0 OR v_country !~ '^[A-Z]{2}$' THEN RETURN false; END IF;
  INSERT INTO public.business_number_charges (business_id, phone_number_id, claim_id, country_code, monthly_price_cents, started_at, billed_at_cost)
    VALUES (target_business_id, target_phone_number_id, claim.id, v_country, v_price, now(), true)
    ON CONFLICT (phone_number_id) DO NOTHING
    RETURNING id INTO inserted_id;
  RETURN inserted_id IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION app.start_registered_number_charge(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.start_registered_number_charge(uuid, uuid) TO lobbystack_worker;
