-- Price-only items live in services with bookable = false and no appointment duration.
-- Calendar-synced services follow an event type, so they stay bookable.
ALTER TABLE public.services
  ADD COLUMN IF NOT EXISTS bookable boolean NOT NULL DEFAULT true;

ALTER TABLE public.services
  ALTER COLUMN duration_minutes DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'services_bookable_duration_check') THEN
    ALTER TABLE public.services
      ADD CONSTRAINT services_bookable_duration_check
      CHECK ((duration_minutes IS NULL OR duration_minutes > 0) AND (NOT bookable OR duration_minutes IS NOT NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'services_calendar_bookable_check') THEN
    ALTER TABLE public.services
      ADD CONSTRAINT services_calendar_bookable_check
      CHECK (sync_source <> 'calendar' OR bookable);
  END IF;
END
$$;
