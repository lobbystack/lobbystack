-- lobbystack:concurrent-index appointment_verifications_call_idx
-- A call's page counts the codes texted on that call, and deleting a call
-- clears call_id here; both scanned the business's verifications without it.
-- Built concurrently, so appointment_change_verifications takes writes while
-- it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS appointment_verifications_call_idx
ON public.appointment_change_verifications (call_id)
WHERE call_id IS NOT NULL;
