-- lobbystack:concurrent-index outbox_pending_available_idx
-- Covers claimOutboxBatch without scanning 14 days of published rows in
-- outbox_available_idx. Built concurrently so outbox_messages takes writes
-- while it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS outbox_pending_available_idx
ON public.outbox_messages (available_at, created_at, id)
WHERE published_at IS NULL AND dead_lettered_at IS NULL;
