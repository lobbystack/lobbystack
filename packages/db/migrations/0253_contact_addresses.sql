-- A contact's postal address. Each field is optional: street lines, city,
-- region, postal code and an ISO 3166-1 alpha-2 country code.
--
-- Addresses live in their own table, not on contacts, so a contact can later
-- hold several labelled ones (home, billing) without moving data. For now a
-- contact has at most one, its primary address, which the unique index on
-- (contact_id) where is_primary enforces. label stays null until labels ship.
CREATE TABLE IF NOT EXISTS public.contact_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  label varchar(60),
  is_primary boolean NOT NULL DEFAULT true,
  street_lines text[] NOT NULL DEFAULT '{}',
  city text,
  region text,
  postal_code varchar(32),
  country varchar(2) CHECK (country IS NULL OR country ~ '^[A-Z]{2}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS contact_addresses_contact_primary_unique ON public.contact_addresses(contact_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS contact_addresses_business_idx ON public.contact_addresses(business_id);

ALTER TABLE public.contact_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_addresses FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS contact_addresses_tenant_isolation ON public.contact_addresses;
CREATE POLICY contact_addresses_tenant_isolation ON public.contact_addresses
  USING (business_id = app.current_business_id() AND (app.current_actor_type() IN ('system', 'worker', 'dispatcher') OR app.has_business_membership(business_id)))
  WITH CHECK (business_id = app.current_business_id() AND (app.current_actor_type() IN ('system', 'worker', 'dispatcher') OR app.has_business_membership(business_id)));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_addresses TO lobbystack_app, lobbystack_worker;
GRANT SELECT ON public.contact_addresses TO lobbystack_readonly;
