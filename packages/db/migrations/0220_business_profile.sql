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
-- Every profile gets written again: a business with knowledge whose
-- summary_fingerprint isn't one of the profile's is on the list the new
-- worker queues at start (app.list_summary_backfill_businesses).

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Migration 0220 needs a role that bypasses row-level security, and % does not.', current_user;
  END IF;
END
$$;

-- One statement moves each summary and marks its business, so a save from the
-- previous release can't land between the copy and the switch and be lost.
-- Sign-up defaults aren't a person's words and stay behind, as 0074 decided:
-- "<name> uses LobbyStack to answer calls." (and the older "to handle calls
-- and SMS."), a demo's "<name> virtual receptionist", and the business name.
WITH switched AS (
  UPDATE public.businesses
  SET summary_source = 'generated',
    summary_regenerate_status = NULL
  WHERE summary_source = 'operator'
  RETURNING id, name, default_locale, NULLIF(btrim(summary, E' \t\r\n'), '') AS text
)
INSERT INTO public.knowledge_snippets (business_id, title, content)
SELECT switched.id,
  CASE split_part(lower(replace(btrim(switched.default_locale), '_', '-')), '-', 1)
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
  switched.text
FROM switched
WHERE switched.text IS NOT NULL
  AND switched.text !~* 'uses LobbyStack to (answer calls|handle calls and SMS)\.?$'
  AND switched.text !~* 'virtual receptionist$'
  AND switched.text <> btrim(switched.name);

UPDATE public.businesses
SET summary_fingerprint = NULL
WHERE summary_fingerprint IS NOT NULL;

-- Businesses whose profile isn't written from their current knowledge: those
-- with knowledge and no fingerprint of the current profile format. A written
-- profile records one starting with 'p1:' (PROFILE_FINGERPRINT_PREFIX in
-- packages/domain/src/server/businessProfile.ts), so a restart doesn't queue
-- it again, while a summary the previous release's worker wrote after this
-- migration ran, with its own fingerprint, is written again.
CREATE OR REPLACE FUNCTION app.list_summary_backfill_businesses()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT b.id
  FROM public.businesses b
  WHERE (b.summary_fingerprint IS NULL OR b.summary_fingerprint NOT LIKE 'p1:%')
    AND (
      EXISTS (SELECT 1 FROM public.knowledge_snippets s WHERE s.business_id = b.id AND s.active)
      OR EXISTS (SELECT 1 FROM public.knowledge_documents d WHERE d.business_id = b.id AND d.active AND d.status = 'indexed')
    )
    AND session_user = 'lobbystack_dispatcher'
    AND NULLIF(current_setting('app.actor_type', true), '') = 'dispatcher'
$$;
