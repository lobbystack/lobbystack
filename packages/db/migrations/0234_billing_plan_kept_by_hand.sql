-- A plan the host keeps by hand. Polar's webhooks and the scheduled billing
-- sync leave the account's plan, status and period end as they are, as they
-- do a managed plan, but the plan stays the one it is, such as Pro.
--
-- The constant default fills existing rows without rewriting the table, and
-- code from before this migration never names the column, so the admin and
-- worker still running it keep working while the release rolls out.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.billing_accounts
  ADD COLUMN IF NOT EXISTS plan_kept_by_hand boolean NOT NULL DEFAULT false;

-- A business's own operators pass the billing account's RLS policy, so they
-- could otherwise keep a paid plan forever. Only the system actor sets the
-- flag, as 0142 does for package billing. Migrations run as the owner.
DROP TRIGGER IF EXISTS billing_accounts_keep_plan_kept_by_hand_before_insert ON public.billing_accounts;
CREATE TRIGGER billing_accounts_keep_plan_kept_by_hand_before_insert
BEFORE INSERT ON public.billing_accounts
FOR EACH ROW
WHEN (NEW.plan_kept_by_hand)
EXECUTE FUNCTION app.keep_package_billing_with_system();

DROP TRIGGER IF EXISTS billing_accounts_keep_plan_kept_by_hand_before_update ON public.billing_accounts;
CREATE TRIGGER billing_accounts_keep_plan_kept_by_hand_before_update
BEFORE UPDATE ON public.billing_accounts
FOR EACH ROW
WHEN (OLD.plan_kept_by_hand IS DISTINCT FROM NEW.plan_kept_by_hand)
EXECUTE FUNCTION app.keep_package_billing_with_system();

-- LobbyStack's own business on its cloud keeps its Pro plan by hand. It's the
-- business the production marketing site's demo call reaches, by the slug
-- WEB_CALL_PUBLIC_BUSINESS_SLUG names for production in .railway/railway.ts.
-- Slugs are unique, and no other deployment has a business with this one, so
-- there the update changes nothing.
UPDATE public.billing_accounts account
SET plan_kept_by_hand = true, updated_at = now()
FROM public.businesses business
WHERE business.id = account.business_id
  AND business.slug = 'lobbystack-mp35s9y1'
  AND NOT account.plan_kept_by_hand;
