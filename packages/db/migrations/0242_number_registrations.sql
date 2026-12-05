-- A business's own registration with a carrier, for countries whose regulator
-- wants the business that answers a number on the paperwork: a Twilio
-- regulatory bundle or a Telnyx requirement group. Rows hold the carrier's IDs
-- and the review's outcome only. The names, numbers and documents the business
-- submits go to the carrier and are never stored here. Once the carrier
-- approves, the worker buys the business's number under the registration. See
-- docs/specs/international-numbers.md.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.number_registrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  carrier varchar(32) NOT NULL,
  country_code varchar(2) NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  number_kind varchar(16) NOT NULL CHECK (number_kind IN ('local', 'mobile', 'toll_free')),
  status varchar(24) NOT NULL DEFAULT 'submitting' CHECK (status IN ('submitting', 'in_review', 'approved', 'rejected', 'failed', 'canceled')),
  carrier_registration_id varchar(128),
  carrier_end_user_id varchar(128),
  carrier_address_id varchar(128),
  carrier_document_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- The area the business picked and the number it prefers, if the carrier still has it.
  selection jsonb NOT NULL DEFAULT '{}'::jsonb,
  monthly_price_cents integer CHECK (monthly_price_cents IS NULL OR monthly_price_cents >= 0),
  rejection_reason text,
  rejected_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  claim_id uuid REFERENCES public.onboarding_number_claim_events(id) ON DELETE SET NULL,
  submitted_at timestamptz,
  decided_at timestamptz,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One open registration per business, country and kind.
CREATE UNIQUE INDEX IF NOT EXISTS number_registrations_open_unique ON public.number_registrations (business_id, country_code, number_kind) WHERE status IN ('submitting', 'in_review', 'approved');
CREATE INDEX IF NOT EXISTS number_registrations_business_idx ON public.number_registrations (business_id, created_at DESC);
-- Each business's sync job reads its registrations still in review.
CREATE INDEX IF NOT EXISTS number_registrations_in_review_idx ON public.number_registrations (business_id, last_synced_at) WHERE status = 'in_review';

ALTER TABLE public.number_registrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.number_registrations FORCE ROW LEVEL SECURITY;

-- Members read and write their business's registrations; the domain checks
-- that the writer is an owner or admin. The admin's carrier webhook acts for
-- the business as the worker.
DROP POLICY IF EXISTS number_registrations_tenant_isolation ON public.number_registrations;
CREATE POLICY number_registrations_tenant_isolation ON public.number_registrations
  USING (business_id = app.current_business_id() AND (app.current_actor_type() IN ('system', 'worker') OR app.has_business_membership(business_id)))
  WITH CHECK (business_id = app.current_business_id() AND (app.current_actor_type() IN ('system', 'worker') OR app.has_business_membership(business_id)));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.number_registrations TO lobbystack_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.number_registrations TO lobbystack_worker;
GRANT SELECT ON public.number_registrations TO lobbystack_readonly;
