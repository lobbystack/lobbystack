-- The weekly website refresh sends a page to the crawling provider only when
-- it changed. Each crawled page keeps what tells that cheaply: the ETag and
-- Last-Modified its server sent, the <lastmod> its sitemap gave, and a
-- fingerprint and length of its visible text, read with a plain request.
-- page_scraped_at is when the provider last read it; page_checked_at when the
-- refresh last looked. All are nullable and only the worker writes them, so
-- the previous release's worker keeps working while it drains. The existing
-- knowledge_documents RLS policy covers the new columns.
--
-- website_refresh_budgets counts, per UTC day, the pages refreshes sent to
-- the crawling provider, across every business, so one shared account isn't
-- drained by the weekly reads. stopped_at marks a day the provider said the
-- account was out of credits; refreshes wait for the next day.

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.knowledge_documents
  ADD COLUMN IF NOT EXISTS page_etag text,
  ADD COLUMN IF NOT EXISTS page_last_modified text,
  ADD COLUMN IF NOT EXISTS page_sitemap_lastmod timestamptz,
  ADD COLUMN IF NOT EXISTS page_text_fingerprint varchar(64),
  ADD COLUMN IF NOT EXISTS page_text_length integer,
  ADD COLUMN IF NOT EXISTS page_scraped_at timestamptz,
  ADD COLUMN IF NOT EXISTS page_checked_at timestamptz;

CREATE TABLE IF NOT EXISTS public.website_refresh_budgets (
  day date PRIMARY KEY,
  pages_sent integer NOT NULL DEFAULT 0 CHECK (pages_sent >= 0),
  stopped_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.website_refresh_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.website_refresh_budgets FORCE ROW LEVEL SECURITY;

-- Only the worker, which runs the refreshes, reads and moves the counts.
DROP POLICY IF EXISTS website_refresh_budgets_worker ON public.website_refresh_budgets;
CREATE POLICY website_refresh_budgets_worker ON public.website_refresh_budgets
  USING (app.current_actor_type() = 'worker')
  WITH CHECK (app.current_actor_type() = 'worker');

GRANT SELECT, INSERT, UPDATE ON public.website_refresh_budgets TO lobbystack_worker;
GRANT SELECT ON public.website_refresh_budgets TO lobbystack_readonly;
