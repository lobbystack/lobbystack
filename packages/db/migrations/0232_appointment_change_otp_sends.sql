-- issueAppointmentChangeOtp counted wrong codes but not sends, so a caller
-- could have the same change texted a new code as often as they asked.
-- otp_send_count counts the codes each change has queued, and the daily
-- limit per caller's number adds them up.
--
-- A NOT NULL column with a constant default changes only the catalog.

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.appointment_change_verifications ADD COLUMN IF NOT EXISTS otp_send_count integer NOT NULL DEFAULT 0;
