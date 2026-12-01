-- Fills search_vector (0227) for the chunks written before it. The update
-- takes row locks only, so searches keep reading while it runs. It skips rows
-- another transaction holds, such as a worker re-indexing a document, rather
-- than wait on them and risk a deadlock; search parses a skipped row's text
-- as before, and the row gets its search_vector when its content is next
-- written. The update leaves content alone, so the trigger doesn't run again.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15min';

UPDATE public.knowledge_chunks chunk
SET search_vector = to_tsvector('simple'::regconfig, chunk.content)
WHERE chunk.id IN (
  SELECT pending.id
  FROM public.knowledge_chunks pending
  WHERE pending.search_vector IS NULL
  FOR UPDATE SKIP LOCKED
);
