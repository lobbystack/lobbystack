-- A page someone deletes from a website's knowledge stays out of it: the
-- website's next read and its weekly refresh skip the addresses listed here,
-- written as the page's stored source URL. Deleting the website drops the
-- list with its job. The table's row-level security covers the new column.
alter table public.website_ingestion_jobs add column excluded_page_urls text[] not null default '{}'::text[];
