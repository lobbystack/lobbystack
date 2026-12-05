-- Numbers a business buys under its own carrier registration (migration 0242)
-- cost what the carrier charges for them, with no margin, and none of them is
-- the plan's included number. Each bills through the extra numbers add-on's
-- meter, from the month it's bought or, for a free trial number, from the
-- month the business starts paying. A registration can also start the free
-- trial, through the checks every free trial number goes through, the
-- verified mobile among them, with the documents and the carrier's review on
-- top. See docs/specs/international-numbers.md.

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.number_registrations ADD COLUMN IF NOT EXISTS trial boolean NOT NULL DEFAULT false;
-- The device, browser time zone and keyed trial marks (migration 0239) a trial
-- registration came with, which its trial's claim checks and records as any
-- trial's claim does. The worker that makes the claim can't read the
-- submitter's phone or the marks' secret, so the admin keeps them here.
ALTER TABLE public.number_registrations
  ADD COLUMN IF NOT EXISTS trial_device_hash text,
  ADD COLUMN IF NOT EXISTS trial_browser_timezone text,
  ADD COLUMN IF NOT EXISTS trial_user_key text,
  ADD COLUMN IF NOT EXISTS trial_phone_key text,
  ADD COLUMN IF NOT EXISTS trial_key_version smallint;
ALTER TABLE public.business_number_charges ADD COLUMN IF NOT EXISTS billed_at_cost boolean NOT NULL DEFAULT false;

-- Migration 0218's function, with numbers billed at cost charged whatever
-- their place, and left out of the count that finds the included one.
CREATE OR REPLACE FUNCTION app.due_business_number_charges(as_of timestamptz, max_rows integer, skip_charge_ids uuid[])
RETURNS TABLE (charge_id uuid, business_id uuid, billing_key text, country_code text, month integer, period_start timestamptz, amount_cents integer, charged boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, app, pg_catalog
AS $$
  WITH held AS (
    SELECT number.id, number.business_id, row_number() OVER (PARTITION BY number.business_id ORDER BY number.created_at, number.id) AS position
    FROM public.phone_numbers number
    WHERE number.status IN ('active', 'provisioning')
      AND number.reclaim_scheduled_at IS NULL
      AND number.business_id IN (SELECT charge.business_id FROM public.business_number_charges charge)
      AND NOT EXISTS (SELECT 1 FROM public.business_number_charges at_cost WHERE at_cost.phone_number_id = number.id AND at_cost.billed_at_cost)
  ), due AS (
    SELECT charge.id, charge.business_id, account.billing_key, charge.country_code::text AS country_code, charge.months_settled,
      charge.started_at + make_interval(months => charge.months_settled) AS period_start,
      charge.monthly_price_cents,
      account.billing_key IS NOT NULL AND (
        (charge.billed_at_cost AND number.reclaim_scheduled_at IS NULL)
        OR (held.id IS NOT NULL AND held.position > COALESCE(app.extra_number_included(charge.business_id), 2147483647))
      ) AS chargeable
    FROM public.business_number_charges charge
    INNER JOIN public.phone_numbers number ON number.id = charge.phone_number_id AND number.status IN ('active', 'provisioning')
    LEFT JOIN public.billing_accounts account ON account.business_id = charge.business_id
    LEFT JOIN held ON held.id = charge.phone_number_id
    WHERE current_setting('app.actor_type', true) = 'worker'
      AND charge.started_at + make_interval(months => charge.months_settled) <= as_of
      AND charge.id <> ALL (COALESCE(skip_charge_ids, '{}'::uuid[]))
  )
  SELECT due.id, due.business_id, due.billing_key, due.country_code, due.months_settled, due.period_start, due.monthly_price_cents, due.chargeable
  FROM due
  WHERE NOT due.chargeable OR app.extra_numbers_subscription_live(due.business_id)
  ORDER BY due.period_start, due.id
  LIMIT GREATEST(max_rows, 0)
$$;
REVOKE ALL ON FUNCTION app.due_business_number_charges(timestamptz, integer, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_business_number_charges(timestamptz, integer, uuid[]) TO lobbystack_worker;

-- Reserves the number the worker picked for an approved registration, as the
-- business's first number. A business that pays by now gets it as a paid
-- number. One that doesn't gets it as its free trial when the registration
-- was submitted for one, through the same checks as app.reserve_trial_number_claim
-- (migration 0239): a verified email, the submitter's mobile verified at the
-- phone step in this workspace as a mobile from the number's country, and once
-- per workspace, person, phone and device, by trial and by mark.
CREATE OR REPLACE FUNCTION app.reserve_registered_number_claim(target_business_id uuid, target_registration_id uuid, target_e164 text, selection jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE registration public.number_registrations%ROWTYPE; business_row public.businesses%ROWTYPE; new_claim_id uuid; request_key text; is_trial boolean;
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
  mark_user_key := NULLIF(btrim(registration.trial_user_key), '');
  mark_phone_key := NULLIF(btrim(registration.trial_phone_key), '');
  mark_key_version := CASE WHEN mark_user_key IS NULL AND mark_phone_key IS NULL THEN NULL ELSE registration.trial_key_version END;
  is_trial := business_row.deployment_mode = 'cloud' AND NOT app.has_live_entitlement(target_business_id);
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
  INSERT INTO public.onboarding_number_claim_events(business_id, user_id, purpose, requested_e164, selection_context, claim_token_hash, idempotency_key, status)
    VALUES (target_business_id, registration.created_by, 'onboarding', target_e164, selection || jsonb_build_object('trial', is_trial) || CASE WHEN is_trial THEN jsonb_build_object('verifiedPhone', user_phone) ELSE '{}'::jsonb END, request_key, request_key, 'reserved')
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

-- Starts the monthly charges of a number bought under the business's own
-- registration, at the price the claim carries, from now. The worker calls it
-- when it buys a paid number, or when a trial number's business starts
-- paying. A self-hosted server has no hosted billing, so nothing starts there.
CREATE OR REPLACE FUNCTION app.start_registered_number_charge(target_business_id uuid, target_phone_number_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE claim public.onboarding_number_claim_events%ROWTYPE; v_price integer; v_country text; inserted_id uuid;
BEGIN
  IF NULLIF(current_setting('app.actor_type', true), '') IS DISTINCT FROM 'worker'
    OR target_business_id IS DISTINCT FROM NULLIF(current_setting('app.business_id', true), '')::uuid THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.businesses WHERE id = target_business_id AND deployment_mode = 'cloud') THEN RETURN false; END IF;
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
