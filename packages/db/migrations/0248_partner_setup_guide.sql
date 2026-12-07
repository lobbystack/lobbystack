-- The partner console's setup guide lists what a new partner does first:
-- add its brand, build a demo, connect Stripe, create a package, create a
-- business and choose a tier. The console works out each step's progress
-- from what the partner already set up, so only the steps someone skipped
-- are kept here. They're the partner's, so a step one owner skips stays
-- skipped for the whole team. The ids match PARTNER_SETUP_STEP_IDS in
-- @lobbystack/domain.
--
-- A constant default adds the column without rewriting the table.
ALTER TABLE public.partners
  ADD COLUMN IF NOT EXISTS setup_guide_skipped_steps jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Owners and admins skip steps under 0131's partners_admin_update policy,
-- as they change the partner's other settings. Members only read them.
GRANT UPDATE (setup_guide_skipped_steps) ON public.partners TO lobbystack_app;
