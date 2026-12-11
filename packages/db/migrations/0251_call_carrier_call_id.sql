-- The carrier's own id for a GPT-Live phone call, when the call brings one:
-- the Twilio CallSid of the trunk call, from the X-Twilio-CallSid SIP header.
-- A transfer's leg is a child of that call, so the worker finds it by this id
-- and ends it after the transfer cap (docs/voice/runtime.md). Null for calls
-- that arrived without the header, for Telnyx numbers and for browser calls.
--
-- A nullable column without a default adds without rewriting the table. calls
-- already has row-level security, which covers the new column.
ALTER TABLE public.calls
  ADD COLUMN IF NOT EXISTS carrier_call_id varchar(64);
