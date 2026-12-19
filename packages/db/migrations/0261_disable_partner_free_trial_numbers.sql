-- Disable new free trial phone numbers for partners at the database layer.
-- Already-active legacy trials keep their rows, conversion on upgrade, and
-- scheduled reclamation unchanged.

CREATE OR REPLACE FUNCTION app.partner_number_standing(target_partner_id uuid)
RETURNS TABLE (held integer, included integer, paid_tier boolean, counted boolean, trial_available boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, app, pg_catalog
AS $$
  SELECT app.count_partner_numbers(target_partner_id),
    app.partner_included_numbers(target_partner_id),
    app.partner_paid_tier(target_partner_id),
    app.partner_tier_billing(),
    false
  WHERE app.business_partner(NULLIF(current_setting('app.business_id', true), '')::uuid) = target_partner_id
    -- Inside SECURITY DEFINER current_user is the owner, so app.current_actor_type()
    -- would read 'none'; read the setting.
    OR (current_setting('app.actor_type', true) = 'operator' AND app.partner_role(target_partner_id) IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION app.partner_number_standing(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.partner_number_standing(uuid) TO lobbystack_app, lobbystack_worker;

-- Same partner claim guard as 0179, except free-tier partner trial numbers
-- are no longer issued. New claims with selection_context.trial = 'true' are
-- refused with partner_number_limit_reached. Replacement claims still require
-- a paid tier whenever the deployment bills tiers.
CREATE OR REPLACE FUNCTION app.check_partner_number_claim()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_catalog
AS $$
DECLARE
  claim_partner_id uuid;
  claim_deployment_mode text;
  tier_billing boolean;
  included integer;
  daily_quota integer;
  monthly_quota integer;
BEGIN
  SELECT business.partner_id, business.deployment_mode INTO claim_partner_id, claim_deployment_mode FROM public.businesses business WHERE business.id = NEW.business_id;
  IF claim_partner_id IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('partner-numbers:' || claim_partner_id::text, 0));
  tier_billing := app.partner_tier_billing();
  included := app.partner_included_numbers(claim_partner_id);
  daily_quota := CASE WHEN tier_billing THEN GREATEST(2, included) ELSE 2 END;
  monthly_quota := CASE WHEN tier_billing THEN GREATEST(5, 2 * included) ELSE 5 END;

  IF NEW.purpose = 'onboarding' THEN
    IF NOT tier_billing AND claim_deployment_mode = 'cloud' THEN
      RAISE EXCEPTION 'partner_numbers_unavailable' USING ERRCODE = 'P0001';
    END IF;
    IF COALESCE(NEW.selection_context->>'trial', '') = 'true' THEN
      IF NOT tier_billing OR claim_deployment_mode <> 'cloud' OR NOT app.has_live_entitlement(NEW.business_id)
        OR EXISTS (SELECT 1 FROM public.prospect_demos demo WHERE demo.business_id = NEW.business_id AND demo.status <> 'claimed') THEN
        RAISE EXCEPTION 'partner_numbers_unavailable' USING ERRCODE = 'P0001';
      END IF;
      RAISE EXCEPTION 'partner_number_limit_reached' USING ERRCODE = 'P0001';
    ELSIF tier_billing
      AND app.count_partner_numbers(claim_partner_id) >= included
      AND NOT app.partner_paid_tier(claim_partner_id) THEN
      RAISE EXCEPTION 'partner_number_limit_reached' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.purpose = 'replacement' AND tier_billing AND NOT app.partner_paid_tier(claim_partner_id) THEN
    RAISE EXCEPTION 'partner_number_limit_reached' USING ERRCODE = 'P0001';
  END IF;

  IF (SELECT count(*) FROM public.onboarding_number_claim_events claim WHERE claim.business_id = NEW.business_id AND claim.reserved_at >= now() - interval '1 hour') >= 3 THEN
    RAISE EXCEPTION 'number_claim_rate_limited' USING ERRCODE = 'P0001';
  END IF;
  IF app.count_partner_bought_claims(claim_partner_id, now() - interval '1 day') >= daily_quota THEN
    RAISE EXCEPTION 'daily_claim_quota_reached' USING ERRCODE = 'P0001';
  END IF;
  IF app.count_partner_bought_claims(claim_partner_id, now() - interval '30 days') >= monthly_quota THEN
    RAISE EXCEPTION 'monthly_claim_quota_reached' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.check_partner_number_claim() FROM PUBLIC;
