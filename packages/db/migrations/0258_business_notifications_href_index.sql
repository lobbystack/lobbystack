-- lobbystack:concurrent-index business_notifications_business_href_idx
-- A call's page reads the bell items that link to it by href, which otherwise
-- scans every bell item the business has. Built concurrently, so
-- business_notifications takes writes while it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS business_notifications_business_href_idx
ON public.business_notifications (business_id, href);
