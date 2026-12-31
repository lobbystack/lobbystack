-- Lists every business for the worker's scheduler along with activity and
-- capability flags so businesses without a feature (calendar, Instagram,
-- pending storage, website source, API history, phone/trial/waitlist,
-- reclaimable number, or open registration) skip empty recurring sweeps.
-- Runs as the dispatcher alongside the legacy list_scheduler_businesses().
CREATE OR REPLACE FUNCTION app.list_scheduler_business_capabilities()
RETURNS TABLE (
  business_id uuid,
  active boolean,
  open_registration boolean,
  has_calendar boolean,
  has_instagram boolean,
  has_reclaimable_number boolean,
  has_number_sweep boolean,
  has_pending_storage boolean,
  has_website_source boolean,
  has_api_history boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT
    b.id AS business_id,
    (
      (
        EXISTS (SELECT 1 FROM public.business_memberships m WHERE m.business_id = b.id AND m.status = 'active')
        AND (
          b.onboarding_stage = 'complete'
          OR EXISTS (SELECT 1 FROM public.calls c WHERE c.business_id = b.id AND c.started_at > now() - interval '30 days')
          OR EXISTS (SELECT 1 FROM public.messages msg WHERE msg.business_id = b.id AND msg.created_at > now() - interval '30 days')
          OR EXISTS (
            SELECT 1
            FROM public.business_memberships m
            JOIN public.sessions s ON s.user_id = m.user_id
            WHERE m.business_id = b.id
              AND m.status = 'active'
              AND greatest(s.created_at, s.updated_at) > now() - interval '30 days'
          )
        )
      )
      OR EXISTS (
        SELECT 1
        FROM public.partner_business_opens opened
        WHERE opened.business_id = b.id
          AND opened.partner_id = b.partner_id
          AND opened.opened_at > now() - interval '30 days'
      )
    ) AS active,
    EXISTS (
      SELECT 1 FROM public.number_registrations r
      WHERE r.business_id = b.id AND r.status IN ('submitting', 'in_review')
    ) AS open_registration,
    (
      EXISTS (
        SELECT 1 FROM public.calendar_connections cc
        WHERE cc.business_id = b.id AND cc.status <> 'disconnected'
      )
      OR EXISTS (
        SELECT 1 FROM public.inbox_items ii
        WHERE ii.business_id = b.id AND ii.kind = 'voice_message' AND ii.status = 'open'
      )
    ) AS has_calendar,
    EXISTS (
      SELECT 1 FROM public.instagram_accounts ia
      WHERE ia.business_id = b.id AND ia.status = 'connected'
    ) AS has_instagram,
    EXISTS (
      SELECT 1 FROM public.phone_numbers pn
      WHERE pn.business_id = b.id
        AND pn.reclaim_scheduled_at IS NOT NULL
        AND pn.status IN ('active', 'reclaiming')
    ) AS has_reclaimable_number,
    (
      EXISTS (
        SELECT 1 FROM public.number_trials nt
        WHERE nt.business_id = b.id AND nt.status IN ('active', 'ended')
      )
      OR EXISTS (
        SELECT 1 FROM public.phone_numbers pn
        WHERE pn.business_id = b.id AND pn.status = 'active'
      )
      OR EXISTS (
        SELECT 1 FROM public.number_waitlist nw
        WHERE nw.business_id = b.id AND nw.notified_at IS NULL
      )
    ) AS has_number_sweep,
    EXISTS (
      SELECT 1 FROM public.storage_objects so
      WHERE so.business_id = b.id
        AND (
          (so.status IN ('pending', 'deleting_expired_upload') AND so.expires_at IS NOT NULL)
          OR (so.status NOT IN ('deleted', 'deleting_expired_upload') AND so.retention_until IS NOT NULL AND so.purpose <> 'recording')
        )
    ) AS has_pending_storage,
    EXISTS (
      SELECT 1
      FROM public.website_ingestion_jobs wij
      JOIN public.knowledge_documents kd
        ON kd.id = wij.root_document_id AND kd.business_id = wij.business_id
      WHERE wij.business_id = b.id
        AND wij.status = 'completed'
        AND kd.source_type = 'website'
        AND kd.status = 'indexed'
        AND kd.source_active = true
    ) AS has_website_source,
    (
      EXISTS (SELECT 1 FROM public.webhook_events we WHERE we.business_id = b.id)
      OR EXISTS (
        SELECT 1 FROM public.idempotency_keys ik
        WHERE ik.business_id = b.id AND ik.scope LIKE 'api:%'
      )
    ) AS has_api_history
  FROM public.businesses b
  WHERE session_user = 'lobbystack_dispatcher'
    AND NULLIF(current_setting('app.actor_type', true), '') = 'dispatcher'
$$;

REVOKE ALL ON FUNCTION app.list_scheduler_business_capabilities() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_scheduler_business_capabilities() TO lobbystack_dispatcher;
