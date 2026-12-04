import { createHmac } from "node:crypto";

/**
 * Keyed trial marks (migration 0239). A free trial leaves a mark of its
 * claimer's email and verified phone so the once-per rules outlive a deleted
 * workspace or account. The first marks held an unsalted SHA-256 of each
 * value, which a database dump reverses for a phone number in minutes. A mark
 * now also holds an HMAC-SHA-256 under NUMBER_TRIAL_MARK_SECRET, which only
 * the admin knows. Without the secret the admin passes no keys and the
 * database checks the unsalted hash alone, as before.
 */

/** The version of NUMBER_TRIAL_MARK_SECRET the admin keys marks with, stored with each key. */
export const NUMBER_TRIAL_MARK_KEY_VERSION = 1;

/** The shortest NUMBER_TRIAL_MARK_SECRET the admin uses. */
export const NUMBER_TRIAL_MARK_SECRET_MIN_LENGTH = 32;

export type NumberTrialMarkKind = "user" | "phone";

/** The keys a trial check or claim passes, or null keys without a secret. */
export type NumberTrialMarkKeys = { version: number | null; userKey: string | null; phoneKey: string | null };

export const NO_NUMBER_TRIAL_MARK_KEYS: NumberTrialMarkKeys = Object.freeze({ version: null, userKey: null, phoneKey: null });

type Environment = Readonly<Record<string, string | undefined>>;

// The prefix of .env.example's placeholders, which are public.
const PLACEHOLDER_PREFIX = "replace-with-";

/** NUMBER_TRIAL_MARK_SECRET, or null when it's unset, shorter than 32 characters or still the example's placeholder. */
export function numberTrialMarkSecret(environment: Environment = process.env): string | null {
  const value = environment.NUMBER_TRIAL_MARK_SECRET;
  return value && value.length >= NUMBER_TRIAL_MARK_SECRET_MIN_LENGTH && !value.trim().toLowerCase().startsWith(PLACEHOLDER_PREFIX) ? value : null;
}

/**
 * The keyed mark of an email or a phone, or null without a value. The value
 * is trimmed and lowercased first, as the unsalted hash does.
 */
export function numberTrialMarkKey(secret: string, kind: NumberTrialMarkKind, value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  return createHmac("sha256", secret).update(`number-trial-${kind}:${normalized}`, "utf8").digest("hex");
}

/** The keys for a claimer's email and phone, or null keys when the deployment has no secret. */
export function numberTrialMarkKeys(values: { email?: string | null | undefined; phone?: string | null | undefined }, environment: Environment = process.env): NumberTrialMarkKeys {
  const secret = numberTrialMarkSecret(environment);
  if (!secret) return NO_NUMBER_TRIAL_MARK_KEYS;
  return { version: NUMBER_TRIAL_MARK_KEY_VERSION, userKey: numberTrialMarkKey(secret, "user", values.email), phoneKey: numberTrialMarkKey(secret, "phone", values.phone) };
}

/**
 * The startup warning for a production cloud admin that sells numbers without
 * a usable NUMBER_TRIAL_MARK_SECRET, or null. Only a cloud deployment offers
 * free trial numbers.
 */
export function numberTrialMarkSecretWarning(environment: Environment, numbersConfigured: boolean): string | null {
  if (environment.NODE_ENV !== "production" || environment.DEPLOYMENT_MODE?.trim() !== "cloud" || !numbersConfigured || numberTrialMarkSecret(environment)) return null;
  const value = environment.NUMBER_TRIAL_MARK_SECRET;
  if (!value) return "NUMBER_TRIAL_MARK_SECRET isn't set, so free trial marks keep only an unsalted hash of each email and phone. Set it to a random value of 32 characters or more.";
  if (value.length < NUMBER_TRIAL_MARK_SECRET_MIN_LENGTH) return `NUMBER_TRIAL_MARK_SECRET is shorter than ${NUMBER_TRIAL_MARK_SECRET_MIN_LENGTH} characters, so free trial marks keep only an unsalted hash of each email and phone.`;
  return "NUMBER_TRIAL_MARK_SECRET still holds the example placeholder, so free trial marks keep only an unsalted hash of each email and phone.";
}
