import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import { NO_NUMBER_TRIAL_MARK_KEYS, NUMBER_TRIAL_MARK_KEY_VERSION, numberTrialMarkKey, numberTrialMarkKeys, numberTrialMarkSecret, numberTrialMarkSecretWarning } from "./numberTrialMarks";

// Test-only values: a placeholder secret and phone numbers from the reserved 555-01xx range.
const secret = "test-only-number-trial-mark-secret-0123456789";
const phone = "+14165550111";

describe("keyed trial marks", () => {
  it("is an HMAC-SHA-256 of the trimmed, lowercased value under the secret, not the unsalted hash", () => {
    const key = numberTrialMarkKey(secret, "phone", ` ${phone} `);
    expect(key).toBe(createHmac("sha256", secret).update(`number-trial-phone:${phone}`).digest("hex"));
    expect(key).not.toBe(createHash("sha256").update(`number-trial-phone:${phone}`).digest("hex"));
    expect(numberTrialMarkKey(secret, "user", "Owner@Example.Invalid")).toBe(numberTrialMarkKey(secret, "user", "owner@example.invalid"));
    // The kind is part of the key, so an email and a phone never collide.
    expect(numberTrialMarkKey(secret, "user", phone)).not.toBe(key);
    // Another secret gives another key.
    expect(numberTrialMarkKey(`${secret}-other`, "phone", phone)).not.toBe(key);
  });

  it("gives no key for a missing, empty or blank value", () => {
    for (const value of [null, undefined, "", "   "]) expect(numberTrialMarkKey(secret, "phone", value)).toBeNull();
  });

  it("uses the secret only when it has 32 characters or more", () => {
    expect(numberTrialMarkSecret({})).toBeNull();
    expect(numberTrialMarkSecret({ NUMBER_TRIAL_MARK_SECRET: "x".repeat(31) })).toBeNull();
    expect(numberTrialMarkSecret({ NUMBER_TRIAL_MARK_SECRET: "x".repeat(32) })).toBe("x".repeat(32));
    // .env.example's placeholder is public.
    expect(numberTrialMarkSecret({ NUMBER_TRIAL_MARK_SECRET: "replace-with-at-least-32-random-characters" })).toBeNull();
  });

  it("passes null keys without a secret, so the database checks the unsalted hash alone", () => {
    expect(numberTrialMarkKeys({ email: "owner@example.invalid", phone }, {})).toEqual(NO_NUMBER_TRIAL_MARK_KEYS);
    expect(numberTrialMarkKeys({ email: "owner@example.invalid", phone }, { NUMBER_TRIAL_MARK_SECRET: secret })).toEqual({
      version: NUMBER_TRIAL_MARK_KEY_VERSION,
      userKey: numberTrialMarkKey(secret, "user", "owner@example.invalid"),
      phoneKey: numberTrialMarkKey(secret, "phone", phone),
    });
    expect(numberTrialMarkKeys({ email: "owner@example.invalid", phone: null }, { NUMBER_TRIAL_MARK_SECRET: secret }).phoneKey).toBeNull();
  });

  it("warns at startup only for a production cloud admin that sells numbers without a usable secret", () => {
    const cloud = { NODE_ENV: "production", DEPLOYMENT_MODE: "cloud" };
    expect(numberTrialMarkSecretWarning(cloud, true)).toMatch(/NUMBER_TRIAL_MARK_SECRET isn't set/);
    expect(numberTrialMarkSecretWarning({ ...cloud, NUMBER_TRIAL_MARK_SECRET: "short" }, true)).toMatch(/shorter than 32/);
    expect(numberTrialMarkSecretWarning({ ...cloud, NUMBER_TRIAL_MARK_SECRET: "replace-with-at-least-32-random-characters" }, true)).toMatch(/placeholder/);
    expect(numberTrialMarkSecretWarning({ ...cloud, NUMBER_TRIAL_MARK_SECRET: secret }, true)).toBeNull();
    expect(numberTrialMarkSecretWarning(cloud, false)).toBeNull();
    expect(numberTrialMarkSecretWarning({ ...cloud, NODE_ENV: "development" }, true)).toBeNull();
    // A self-hosted install has no free trial.
    expect(numberTrialMarkSecretWarning({ ...cloud, DEPLOYMENT_MODE: "self_hosted_standard" }, true)).toBeNull();
  });
});
