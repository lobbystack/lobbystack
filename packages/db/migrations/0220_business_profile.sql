-- The business profile replaces the business summary. AI writes it from the
-- business's knowledge, with prices, and nobody edits it: an owner corrects
-- it through knowledge entries. It lives in the summary columns, which the
-- previous release keeps writing while it drains.
--
-- A summary a person wrote (summary_source 'operator') would be lost, so it
-- becomes a shared text entry first, titled "Business summary" in the
-- business's default language. The titles match BUSINESS_SUMMARY_ENTRY_TITLES
-- in packages/shared/src/businessProfile.ts.
--
-- Every profile gets written again: clearing summary_fingerprint puts each
-- business with knowledge on the list the new worker queues at start
-- (app.list_summary_backfill_businesses), after the previous worker stopped.

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Migration 0220 needs a role that bypasses row-level security, and % does not.', current_user;
  END IF;
END
$$;

INSERT INTO public.knowledge_snippets (business_id, title, content)
SELECT business.id,
  CASE split_part(lower(business.default_locale), '-', 1)
    WHEN 'fr' THEN 'Résumé de l''entreprise'
    WHEN 'es' THEN 'Resumen del negocio'
    WHEN 'sr' THEN 'Sažetak firme'
    WHEN 'de' THEN 'Unternehmensübersicht'
    WHEN 'pt' THEN 'Resumo da empresa'
    WHEN 'it' THEN 'Riepilogo dell''attività'
    WHEN 'nl' THEN 'Bedrijfsoverzicht'
    WHEN 'pl' THEN 'Podsumowanie firmy'
    WHEN 'tr' THEN 'İşletme özeti'
    WHEN 'vi' THEN 'Tóm tắt doanh nghiệp'
    WHEN 'tl' THEN 'Buod ng negosyo'
    WHEN 'fil' THEN 'Buod ng negosyo'
    WHEN 'sv' THEN 'Företagsöversikt'
    WHEN 'ru' THEN 'Описание компании'
    WHEN 'uk' THEN 'Опис компанії'
    ELSE 'Business summary'
  END,
  btrim(business.summary)
FROM public.businesses business
WHERE business.summary_source = 'operator'
  AND btrim(business.summary) <> '';

-- Its text is kept, so calls go on using it until the new profile is written.
UPDATE public.businesses
SET summary_source = 'generated',
  summary_regenerate_status = NULL
WHERE summary_source = 'operator';

UPDATE public.businesses
SET summary_fingerprint = NULL
WHERE summary_fingerprint IS NOT NULL;

-- Businesses whose profile isn't written from their current knowledge: those
-- with knowledge and no fingerprint. A written profile records one, so a
-- restart doesn't queue them again.
CREATE OR REPLACE FUNCTION app.list_summary_backfill_businesses()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT b.id
  FROM public.businesses b
  WHERE b.summary_fingerprint IS NULL
    AND (
      EXISTS (SELECT 1 FROM public.knowledge_snippets s WHERE s.business_id = b.id AND s.active)
      OR EXISTS (SELECT 1 FROM public.knowledge_documents d WHERE d.business_id = b.id AND d.active AND d.status = 'indexed')
    )
    AND session_user = 'lobbystack_dispatcher'
    AND NULLIF(current_setting('app.actor_type', true), '') = 'dispatcher'
$$;
