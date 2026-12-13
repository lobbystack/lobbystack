-- Keyed trial marks without the unsalted hash. Migration 0239 kept writing an
-- unsalted SHA-256 of the claimer's email and phone next to each key while
-- the previous admin might still claim without keys. Every admin now keys its
-- claims with NUMBER_TRIAL_MARK_SECRET, so a mark with a key no longer keeps
-- the hash of the same value, and the keyed marks already written drop theirs.
-- A claim without a key, from an admin without the secret, still writes and
-- checks the unsalted hash. Marks from before the keys keep their hash until
-- the hourly prune removes it.
CREATE OR REPLACE FUNCTION app.mark_number_trial()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.number_trial_marks(trial_id, user_hash, phone_hash, ip_hash, device_hash, user_key, phone_key, key_version, failed, created_at)
    SELECT NEW.id,
      CASE WHEN NEW.user_key IS NULL THEN app.number_trial_mark_hash('user', COALESCE(u.normalized_email, NEW.user_id::text)) END,
      CASE WHEN NEW.phone_key IS NULL THEN app.number_trial_mark_hash('phone', NEW.verified_phone) END,
      NEW.ip_hash, NEW.device_hash,
      NEW.user_key, NEW.phone_key, CASE WHEN NEW.user_key IS NULL AND NEW.phone_key IS NULL THEN NULL ELSE NEW.key_version END, NEW.status = 'failed', NEW.created_at
    FROM (SELECT 1) AS one LEFT JOIN public.users u ON u.id = NEW.user_id
    ON CONFLICT (trial_id) DO NOTHING;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    UPDATE public.number_trial_marks SET failed = NEW.status = 'failed' WHERE trial_id = NEW.id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.mark_number_trial() FROM PUBLIC;

UPDATE public.number_trial_marks SET user_hash = NULL WHERE user_key IS NOT NULL AND user_hash IS NOT NULL;
UPDATE public.number_trial_marks SET phone_hash = NULL WHERE phone_key IS NOT NULL AND phone_hash IS NOT NULL;
