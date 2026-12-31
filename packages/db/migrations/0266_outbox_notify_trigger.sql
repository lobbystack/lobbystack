-- Wakes the worker's outbox dispatcher as soon as a transaction commits new
-- outbox rows, so the dispatcher can back off while idle instead of polling
-- every 500ms.
CREATE OR REPLACE FUNCTION app.notify_outbox_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
BEGIN
  PERFORM pg_notify('lobbystack_outbox', '');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS outbox_messages_notify_trigger ON public.outbox_messages;
CREATE TRIGGER outbox_messages_notify_trigger
AFTER INSERT ON public.outbox_messages
FOR EACH STATEMENT
EXECUTE FUNCTION app.notify_outbox_message();
