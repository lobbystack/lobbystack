-- A call the agent didn't take and Twilio forwarded to the business's own
-- phone still counts toward the plan's calls at once. Each row is one
-- forward, keyed on the carrier's call ID, open until the <Dial> action
-- callback reports it over. Rows hold no caller details, stay out of the call
-- log and billing, and are deleted once they're too old to count.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.refused_call_forwards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  provider_call_id varchar(64) NOT NULL CHECK (provider_call_id <> ''),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS refused_call_forwards_provider_call_unique ON public.refused_call_forwards (provider_call_id);
CREATE INDEX IF NOT EXISTS refused_call_forwards_business_started_idx ON public.refused_call_forwards (business_id, started_at);

ALTER TABLE public.refused_call_forwards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refused_call_forwards FORCE ROW LEVEL SECURITY;

-- The admin's carrier webhooks act for the business as the worker.
DROP POLICY IF EXISTS refused_call_forwards_tenant_isolation ON public.refused_call_forwards;
CREATE POLICY refused_call_forwards_tenant_isolation ON public.refused_call_forwards
  USING (business_id = app.current_business_id() AND app.current_actor_type() IN ('system', 'worker'))
  WITH CHECK (business_id = app.current_business_id() AND app.current_actor_type() IN ('system', 'worker'));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.refused_call_forwards TO lobbystack_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.refused_call_forwards TO lobbystack_worker;
GRANT SELECT ON public.refused_call_forwards TO lobbystack_readonly;
