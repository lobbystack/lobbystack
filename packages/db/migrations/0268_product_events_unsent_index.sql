-- lobbystack:concurrent-index product_events_unsent_idx
-- Covers loadPendingProductEvents without scanning already-sent rows in
-- product_events_pending_idx. Built concurrently so product_events takes
-- writes while it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS product_events_unsent_idx
ON public.product_events (business_id, occurred_at)
WHERE sent_at IS NULL;
