-- Deleting a workspace or an account deleted its trial rows (number_trials
-- cascades from businesses and users), and with them every once-per-account,
-- per-phone, per-network and per-device check. Each trial now also leaves a
-- mark that outlives both: hashes of the claimer's email and verified phone,
-- the app's network and device hashes, and when it started. The checks read
-- the marks. The worker clears the network and device hashes after 31 days,
-- past their 30-day windows, and deletes a mark 12 months after its trial
-- started (app.prune_number_trial_marks).
CREATE TABLE IF NOT EXISTS public.number_trial_marks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Cleared when the trial's row goes with its workspace or account.
  trial_id uuid UNIQUE REFERENCES public.number_trials(id) ON DELETE SET NULL,
  user_hash text NOT NULL,
  phone_hash text,
  ip_hash text,
  device_hash text,
  -- A failed purchase doesn't use up a trial, so it marks nothing.
  failed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS number_trial_marks_user_idx ON public.number_trial_marks (user_hash);
CREATE INDEX IF NOT EXISTS number_trial_marks_phone_idx ON public.number_trial_marks (phone_hash);
CREATE INDEX IF NOT EXISTS number_trial_marks_ip_created_idx ON public.number_trial_marks (ip_hash, created_at);
CREATE INDEX IF NOT EXISTS number_trial_marks_device_created_idx ON public.number_trial_marks (device_hash, created_at);
CREATE INDEX IF NOT EXISTS number_trial_marks_created_idx ON public.number_trial_marks (created_at);

-- No runtime role reads or writes the marks: the definer functions below do.
ALTER TABLE public.number_trial_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.number_trial_marks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS number_trial_marks_none ON public.number_trial_marks;
CREATE POLICY number_trial_marks_none ON public.number_trial_marks USING (false) WITH CHECK (false);
REVOKE ALL ON public.number_trial_marks FROM PUBLIC;

-- A mark's hash of an email or a phone, so the mark keeps neither.
CREATE OR REPLACE FUNCTION app.number_trial_mark_hash(kind text, value text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN value IS NULL OR value = '' THEN NULL ELSE encode(sha256(convert_to('number-trial-' || kind || ':' || lower(btrim(value)), 'UTF8')), 'hex') END
$$;
REVOKE ALL ON FUNCTION app.number_trial_mark_hash(text, text) FROM PUBLIC;

-- Every trial row, however it's claimed, leaves its mark, and a purchase that
-- fails clears it.
CREATE OR REPLACE FUNCTION app.mark_number_trial()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.number_trial_marks(trial_id, user_hash, phone_hash, ip_hash, device_hash, failed, created_at)
    SELECT NEW.id, app.number_trial_mark_hash('user', COALESCE(u.normalized_email, NEW.user_id::text)), app.number_trial_mark_hash('phone', NEW.verified_phone), NEW.ip_hash, NEW.device_hash, NEW.status = 'failed', NEW.created_at
    FROM (SELECT 1) AS one LEFT JOIN public.users u ON u.id = NEW.user_id
    ON CONFLICT (trial_id) DO NOTHING;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    UPDATE public.number_trial_marks SET failed = NEW.status = 'failed' WHERE trial_id = NEW.id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.mark_number_trial() FROM PUBLIC;
DROP TRIGGER IF EXISTS number_trials_mark ON public.number_trials;
CREATE TRIGGER number_trials_mark AFTER INSERT OR UPDATE OF status ON public.number_trials FOR EACH ROW EXECUTE FUNCTION app.mark_number_trial();

-- The trials already there, within the marks' 12 months.
INSERT INTO public.number_trial_marks(trial_id, user_hash, phone_hash, ip_hash, device_hash, failed, created_at)
SELECT t.id, app.number_trial_mark_hash('user', COALESCE(u.normalized_email, t.user_id::text)), app.number_trial_mark_hash('phone', t.verified_phone),
  CASE WHEN t.created_at >= now() - interval '31 days' THEN t.ip_hash END, CASE WHEN t.created_at >= now() - interval '31 days' THEN t.device_hash END,
  t.status = 'failed', t.created_at
FROM public.number_trials t LEFT JOIN public.users u ON u.id = t.user_id
WHERE t.created_at >= now() - interval '12 months'
ON CONFLICT (trial_id) DO NOTHING;

-- The pre-checks read the marks the way the claim does.
CREATE OR REPLACE FUNCTION app.number_trial_used(target_business_id uuid, target_user_id uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE user_row public.users%ROWTYPE;
BEGIN
  IF session_user <> 'lobbystack_app' OR target_user_id <> NULLIF(current_setting('app.user_id', true), '')::uuid OR target_business_id <> NULLIF(current_setting('app.business_id', true), '')::uuid OR NOT app.has_business_membership(target_business_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  SELECT * INTO user_row FROM public.users WHERE id = target_user_id;
  RETURN EXISTS (SELECT 1 FROM public.number_trials WHERE status <> 'failed' AND (business_id = target_business_id OR user_id = target_user_id OR verified_phone = (CASE WHEN user_row.phone_verified_at IS NOT NULL THEN user_row.phone END)))
    OR EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND (user_hash = app.number_trial_mark_hash('user', user_row.normalized_email) OR (user_row.phone_verified_at IS NOT NULL AND phone_hash = app.number_trial_mark_hash('phone', user_row.phone))));
END $$;

CREATE OR REPLACE FUNCTION app.number_trial_ip_used(target_business_id uuid, target_user_id uuid, request_ip_hash text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  IF session_user <> 'lobbystack_app' OR target_user_id <> NULLIF(current_setting('app.user_id', true), '')::uuid OR target_business_id <> NULLIF(current_setting('app.business_id', true), '')::uuid OR NOT app.has_business_membership(target_business_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  IF request_ip_hash IS NULL THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND ip_hash = request_ip_hash AND created_at >= now() - interval '30 days');
END $$;

CREATE OR REPLACE FUNCTION app.number_trial_device_used(target_business_id uuid, target_user_id uuid, request_device_hash text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  IF session_user <> 'lobbystack_app' OR target_user_id <> NULLIF(current_setting('app.user_id', true), '')::uuid OR target_business_id <> NULLIF(current_setting('app.business_id', true), '')::uuid OR NOT app.has_business_membership(target_business_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  IF request_device_hash IS NULL THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND device_hash = request_device_hash AND created_at >= now() - interval '30 days');
END $$;

-- app.reserve_trial_number_claim as migration 0229 left it, reading the marks
-- for every once-per rule.
CREATE OR REPLACE FUNCTION app.reserve_trial_number_claim(target_business_id uuid, target_user_id uuid, target_e164 text, selection jsonb, token_hash text, request_key text, request_ip_hash text, request_device_hash text, request_browser_timezone text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
DECLARE new_claim_id uuid; business_row public.businesses%ROWTYPE; user_phone text; user_phone_verified_at timestamptz; user_email_verified boolean; user_email text; without_sms boolean; partner_member_claim boolean;
BEGIN
  IF session_user <> 'lobbystack_app' OR target_user_id <> NULLIF(current_setting('app.user_id', true), '')::uuid OR target_business_id <> NULLIF(current_setting('app.business_id', true), '')::uuid OR NOT app.has_business_membership(target_business_id) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  partner_member_claim := NOT app.has_team_membership(target_business_id);
  without_sms := COALESCE(selection->>'withoutSms', '') = 'true';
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
  IF without_sms THEN
    -- The dashboard checked the email and network. A phone the claimer has
    -- verified elsewhere is still recorded, so it can't carry a second trial.
    IF request_ip_hash IS NULL THEN RAISE EXCEPTION 'phone_verification_required' USING ERRCODE = 'P0001'; END IF;
    IF user_phone_verified_at IS NULL THEN user_phone := NULL; END IF;
  ELSIF user_phone IS NULL OR user_phone_verified_at IS NULL OR user_phone <> COALESCE(selection->>'verifiedPhone', '') THEN
    RAISE EXCEPTION 'phone_verification_required' USING ERRCODE = 'P0001';
  END IF;
  -- The kept marks count trials whose workspace or account was deleted since.
  IF EXISTS (SELECT 1 FROM public.number_trials WHERE status <> 'failed' AND (business_id = target_business_id OR user_id = target_user_id OR (user_phone IS NOT NULL AND verified_phone = user_phone)))
    OR EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND (user_hash = app.number_trial_mark_hash('user', user_email) OR (user_phone IS NOT NULL AND phone_hash = app.number_trial_mark_hash('phone', user_phone))))
  THEN RAISE EXCEPTION 'trial_already_used' USING ERRCODE = 'P0001'; END IF;
  IF request_ip_hash IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND ip_hash = request_ip_hash AND created_at >= now() - interval '30 days') THEN RAISE EXCEPTION 'trial_ip_limited' USING ERRCODE = 'P0001'; END IF;
  -- A trial without a text is once per device in 30 days, as it's once per network.
  IF without_sms AND request_device_hash IS NOT NULL AND EXISTS (SELECT 1 FROM public.number_trial_marks WHERE NOT failed AND device_hash = request_device_hash AND created_at >= now() - interval '30 days') THEN RAISE EXCEPTION 'trial_device_limited' USING ERRCODE = 'P0001'; END IF;
  IF NOT partner_member_claim AND (SELECT count(*) FROM public.onboarding_number_claim_events WHERE user_id = target_user_id AND NOT by_partner_member AND reserved_at >= now() - interval '1 hour') >= 3 THEN RAISE EXCEPTION 'number_claim_rate_limited' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO public.onboarding_number_claim_events(business_id,user_id,requested_e164,selection_context,claim_token_hash,idempotency_key,status,by_partner_member) VALUES(target_business_id,target_user_id,target_e164,selection,token_hash,request_key,'reserved',partner_member_claim) RETURNING id INTO new_claim_id;
  INSERT INTO public.number_trials(business_id,user_id,claim_id,verified_phone,ip_hash,device_hash,browser_timezone,status) VALUES(target_business_id,target_user_id,new_claim_id,user_phone,request_ip_hash,request_device_hash,left(request_browser_timezone, 64),'reserved');
  UPDATE public.businesses SET onboarding_stage = CASE WHEN onboarding_stage IN ('goal','attribution','meet','complete') THEN onboarding_stage ELSE 'phone_number_claiming' END, updated_at = now() WHERE id = target_business_id;
  RETURN new_claim_id;
END $$;

-- The worker's hourly sweep: network and device hashes go once their 30-day
-- windows have passed, and a mark goes 12 months after its trial started.
CREATE OR REPLACE FUNCTION app.prune_number_trial_marks(p_now timestamptz)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE deleted integer;
BEGIN
  -- Inside SECURITY DEFINER current_user is the owner, so read the caller's setting.
  IF COALESCE(NULLIF(current_setting('app.actor_type', true), ''), 'none') <> 'worker' THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  UPDATE public.number_trial_marks SET ip_hash = NULL, device_hash = NULL WHERE created_at < p_now - interval '31 days' AND (ip_hash IS NOT NULL OR device_hash IS NOT NULL);
  DELETE FROM public.number_trial_marks WHERE created_at < p_now - interval '12 months';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END $$;
REVOKE ALL ON FUNCTION app.prune_number_trial_marks(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.prune_number_trial_marks(timestamptz) TO lobbystack_worker;
