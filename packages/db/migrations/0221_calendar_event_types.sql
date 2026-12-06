-- Cal.com and Calendly event types become services linked to them. The
-- calendar is the source of truth for a linked service: its name, length,
-- description and price follow the event type, and its open times are the
-- event type's slots, which the reconcile job copies here every 15 minutes.
-- Unlinked services keep sync_source 'manual' and LobbyStack's own
-- availability. The existing services RLS policy covers the new columns.

SET LOCAL lock_timeout = '5s';

-- The connection reference takes no action on delete: setting it null would
-- break services_calendar_link_check for a linked service. Disconnecting a
-- calendar unlinks its services first (unlinkConnectionServicesInTransaction),
-- and deleting a business removes its services in the same statement, before
-- the reference is checked at the statement's end.

ALTER TABLE public.services
  ADD COLUMN IF NOT EXISTS calendar_connection_id uuid REFERENCES public.calendar_connections(id),
  ADD COLUMN IF NOT EXISTS calendar_event_type_id text,
  ADD COLUMN IF NOT EXISTS sync_source varchar(16) NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS meeting_link boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS calendar_slots jsonb,
  ADD COLUMN IF NOT EXISTS calendar_slots_synced_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'services_sync_source_check') THEN
    ALTER TABLE public.services ADD CONSTRAINT services_sync_source_check CHECK (sync_source IN ('manual', 'calendar'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'services_calendar_link_check') THEN
    ALTER TABLE public.services ADD CONSTRAINT services_calendar_link_check CHECK ((sync_source = 'calendar') = (calendar_event_type_id IS NOT NULL AND calendar_connection_id IS NOT NULL));
  END IF;
END
$$;

-- One service per event type of a connection.
CREATE UNIQUE INDEX IF NOT EXISTS services_calendar_event_type_unique
  ON public.services (business_id, calendar_connection_id, calendar_event_type_id)
  WHERE calendar_event_type_id IS NOT NULL AND deleted_at IS NULL;
