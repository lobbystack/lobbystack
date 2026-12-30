-- Denormalizes each conversation's latest message timestamp and preview onto
-- public.conversations so Inbox pagination can scan an index directly instead
-- of running a lateral join + full sort across every conversation of a business.
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS last_message_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_message_preview text;

CREATE OR REPLACE FUNCTION app.sync_conversation_last_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
  target_id uuid;
  latest_at timestamptz;
  latest_body text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.conversations
    SET last_message_at = NEW.created_at,
        last_message_preview = NEW.body
    WHERE id = NEW.conversation_id
      AND (last_message_at IS NULL OR NEW.created_at >= last_message_at);
    RETURN NULL;
  END IF;

  -- On UPDATE (for example privacy scrubbing) or DELETE, recompute the latest
  -- message for the affected conversation(s).
  FOR target_id IN
    SELECT DISTINCT v.id
    FROM (VALUES (OLD.conversation_id), (CASE WHEN TG_OP = 'UPDATE' THEN NEW.conversation_id ELSE NULL END)) AS v(id)
    WHERE v.id IS NOT NULL
  LOOP
    SELECT m.created_at, m.body
    INTO latest_at, latest_body
    FROM public.messages m
    WHERE m.conversation_id = target_id
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 1;

    UPDATE public.conversations
    SET last_message_at = latest_at,
        last_message_preview = latest_body
    WHERE id = target_id;
  END LOOP;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS messages_sync_conversation_last_message_trigger ON public.messages;
CREATE TRIGGER messages_sync_conversation_last_message_trigger
AFTER INSERT OR UPDATE OF body, created_at, conversation_id OR DELETE ON public.messages
FOR EACH ROW
EXECUTE FUNCTION app.sync_conversation_last_message();

UPDATE public.conversations c
SET last_message_at = latest.created_at,
    last_message_preview = latest.body
FROM (
  SELECT DISTINCT ON (m.conversation_id)
    m.conversation_id,
    m.created_at,
    m.body
  FROM public.messages m
  ORDER BY m.conversation_id, m.created_at DESC, m.id DESC
) latest
WHERE c.id = latest.conversation_id
  AND (c.last_message_at IS DISTINCT FROM latest.created_at OR c.last_message_preview IS DISTINCT FROM latest.body);
