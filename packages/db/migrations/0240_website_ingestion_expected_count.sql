-- How many pages a running website read expects to fetch, as the crawling
-- provider reports it, so the dashboard can show imported_count out of it
-- while the read runs. Empty until the provider's first count, and cleared
-- when a read starts again. The table's row-level security covers the new
-- column.
alter table public.website_ingestion_jobs add column expected_count integer;
