SET LOCAL lock_timeout = '5s';

-- Post-call insights extracted from the transcript alongside the summary.
ALTER TABLE public.conversation_sessions ADD COLUMN IF NOT EXISTS insights jsonb;
