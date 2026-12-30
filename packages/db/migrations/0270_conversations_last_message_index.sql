-- lobbystack:concurrent-index conversations_business_last_message_idx
-- Supports O(limit) Inbox pagination directly on conversations without lateral
-- joins. Built concurrently so conversations takes writes while it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversations_business_last_message_idx
ON public.conversations (business_id, last_message_at DESC, id DESC)
WHERE last_message_at IS NOT NULL;
