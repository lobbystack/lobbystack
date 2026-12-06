-- On a website call the caller says or types the number to text, so nothing
-- shows it's theirs. Before LobbyStack records their yes to texts or texts
-- that number, it sends a 4-digit code there and the caller reads it back.
-- Each row is one code for one number on one call. The code itself is only
-- ever stored hashed, and only once the worker sends it. visitor_id is the
-- website visitor the call came from, for the per-visitor limit.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.web_call_phone_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  call_id uuid NOT NULL REFERENCES public.calls(id) ON DELETE CASCADE,
  visitor_id text,
  phone_e164 text NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'verified', 'failed', 'expired', 'superseded')),
  code_hash text,
  expires_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  verified_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS web_call_phone_checks_call_idx ON public.web_call_phone_checks (business_id, call_id, phone_e164);
CREATE INDEX IF NOT EXISTS web_call_phone_checks_phone_idx ON public.web_call_phone_checks (business_id, phone_e164, created_at);
CREATE INDEX IF NOT EXISTS web_call_phone_checks_visitor_idx ON public.web_call_phone_checks (business_id, visitor_id, created_at);

ALTER TABLE public.web_call_phone_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_call_phone_checks FORCE ROW LEVEL SECURITY;

-- The agent's tools and the worker that texts the code act for the business, as the worker.
DROP POLICY IF EXISTS web_call_phone_checks_tenant_isolation ON public.web_call_phone_checks;
CREATE POLICY web_call_phone_checks_tenant_isolation ON public.web_call_phone_checks
  USING (business_id = app.current_business_id() AND app.current_actor_type() IN ('system', 'worker'))
  WITH CHECK (business_id = app.current_business_id() AND app.current_actor_type() IN ('system', 'worker'));

GRANT SELECT, INSERT, UPDATE ON public.web_call_phone_checks TO lobbystack_app;
GRANT SELECT, INSERT, UPDATE ON public.web_call_phone_checks TO lobbystack_worker;
GRANT SELECT ON public.web_call_phone_checks TO lobbystack_readonly;
