-- Keyword search parsed every chunk's text with to_tsvector on each query, up
-- to three times per chunk, so a business with a few thousand chunks ran past
-- the search's 2 s statement timeout. search_vector holds the parsed words
-- once. The trigger fills it on every insert and content change, whichever
-- runtime writes the row, including workers still running the previous
-- release. 0228 fills the rows written before this migration; until it does,
-- and for any row it skips, search parses a null search_vector's text as
-- before.
--
-- Adding a nullable column without a default changes only the catalog. The
-- ACCESS EXCLUSIVE lock it takes lasts until this short transaction commits,
-- so the backfill runs in its own migration and never holds that lock.

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.knowledge_chunks ADD COLUMN IF NOT EXISTS search_vector tsvector;

CREATE OR REPLACE FUNCTION app.set_knowledge_chunk_search_vector()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.search_vector := to_tsvector('simple'::regconfig, NEW.content);
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION app.set_knowledge_chunk_search_vector() FROM PUBLIC;

DROP TRIGGER IF EXISTS knowledge_chunks_search_vector ON public.knowledge_chunks;
CREATE TRIGGER knowledge_chunks_search_vector
BEFORE INSERT OR UPDATE OF content ON public.knowledge_chunks
FOR EACH ROW EXECUTE FUNCTION app.set_knowledge_chunk_search_vector();
