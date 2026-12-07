-- How every agent of a business says its words on calls: names, brands,
-- streets and products. Each entry is {"word": ..., "sayAs": ...}, in the
-- order the operator added them. The domain trims each field, rejects empty
-- ones and keeps one entry per word whatever its case
-- (normalizePronunciations in @lobbystack/shared), and readers skip any
-- entry without both strings, so a malformed row never fails a call.
--
-- A constant default adds the column without rewriting the table, and every
-- business starts with an empty list. Workers that predate this column never
-- read it, and snapshots they build during a deploy carry schemaVersion 4,
-- which newer readers rebuild (SNAPSHOT_SCHEMA_VERSION 5).
ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS pronunciations jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Only a list. NOT VALID skips the scan under the table lock; every existing
-- row holds the default, so VALIDATE then passes without blocking writes.
ALTER TABLE public.businesses DROP CONSTRAINT IF EXISTS businesses_pronunciations_list;
ALTER TABLE public.businesses
  ADD CONSTRAINT businesses_pronunciations_list CHECK (jsonb_typeof(pronunciations) = 'array') NOT VALID;
ALTER TABLE public.businesses VALIDATE CONSTRAINT businesses_pronunciations_list;
