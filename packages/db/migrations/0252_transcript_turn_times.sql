-- When each line of a call transcript started and ended, and whether the
-- caller started speaking over an agent line. Before this, the only time on
-- a line was created_at: when the worker saved it, after the next line had
-- begun, so a long reply read as a long silence.
--
-- Lines saved before this column existed keep null times and false, and
-- readers fall back to created_at.
ALTER TABLE public.transcripts
  ADD COLUMN IF NOT EXISTS started_at timestamptz,
  ADD COLUMN IF NOT EXISTS ended_at timestamptz,
  ADD COLUMN IF NOT EXISTS interrupted boolean NOT NULL DEFAULT false;
