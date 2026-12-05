-- Knowledge search matched text entries and FAQs by their words only, so a
-- French question missed an English FAQ and a paraphrase missed its answer.
-- Each entry now keeps an embedding of its title and content, like a
-- document's chunks, and search reads it beside them. The worker's re-embed
-- job fills it: for a new or changed entry, and for every entry once this
-- release starts, through app.list_reembed_businesses.
--
-- Adding nullable columns without a default changes only the catalog.

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.knowledge_snippets
  ADD COLUMN IF NOT EXISTS embedding vector(1536),
  ADD COLUMN IF NOT EXISTS embedding_fingerprint varchar(64);

-- An edit to an entry's words makes its embedding stale. Clearing it here
-- covers every writer, including workers still running the previous release.
CREATE OR REPLACE FUNCTION app.clear_knowledge_snippet_embedding()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.title IS DISTINCT FROM OLD.title OR NEW.content IS DISTINCT FROM OLD.content THEN
    NEW.embedding := NULL;
    NEW.embedding_fingerprint := NULL;
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION app.clear_knowledge_snippet_embedding() FROM PUBLIC;

DROP TRIGGER IF EXISTS knowledge_snippets_clear_embedding ON public.knowledge_snippets;
CREATE TRIGGER knowledge_snippets_clear_embedding
BEFORE UPDATE OF title, content ON public.knowledge_snippets
FOR EACH ROW EXECUTE FUNCTION app.clear_knowledge_snippet_embedding();

-- Businesses with a chunk or an entry the re-embed job would pick up: embedded
-- with another model, not embedded, or pending or failed. A business holds a
-- few hundred entries at most, read through knowledge_snippets_business_agent_idx.
CREATE OR REPLACE FUNCTION app.list_reembed_businesses(p_fingerprint text)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT b.id
  FROM public.businesses b
  WHERE (
      EXISTS (
        SELECT 1 FROM public.knowledge_chunks c
        WHERE c.business_id = b.id
          AND (c.embedding_fingerprint < p_fingerprint OR c.embedding_fingerprint > p_fingerprint OR c.embedding_fingerprint IS NULL)
      )
      OR EXISTS (
        SELECT 1 FROM public.knowledge_chunks c
        WHERE c.business_id = b.id
          AND (c.embedding IS NULL OR c.embedding_status IN ('pending', 'failed'))
      )
      OR EXISTS (
        SELECT 1 FROM public.knowledge_snippets s
        WHERE s.business_id = b.id
          AND (s.embedding IS NULL OR s.embedding_fingerprint IS DISTINCT FROM p_fingerprint)
      )
    )
    AND session_user = 'lobbystack_dispatcher'
    AND NULLIF(current_setting('app.actor_type', true), '') = 'dispatcher'
$$;

REVOKE ALL ON FUNCTION app.list_reembed_businesses(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_reembed_businesses(text) TO lobbystack_dispatcher;
