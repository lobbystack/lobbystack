// What the full-stack e2e run gives the admin server and the worker, and what
// its specs need to match. Every value is a throwaway: the carriers, Calendly,
// Firecrawl and the embedding provider are fakes, and scripts/e2e-local.sh runs these specs after the others.

// E2E_THIRD_PARTY_PORT moves the fakes off 18092 when another full-stack run holds it.
export const THIRD_PARTY_PORT = Number(process.env.E2E_THIRD_PARTY_PORT ?? 18092);
export const THIRD_PARTY_ORIGIN = `http://127.0.0.1:${THIRD_PARTY_PORT}`;
export const TWILIO_AUTH_TOKEN = "full-stack-e2e-twilio-auth-token";
export const TWILIO_TRUNK_SID = `TK${"e2e0".repeat(8)}`;
export const ZADARMA_API_KEY = "full-stack-e2e-zadarma-key";
export const ZADARMA_API_SECRET = "full-stack-e2e-zadarma-secret";
export const ZADARMA_DOCUMENTS_GROUP_ID = "e2e-documents-group-5";
export const ZADARMA_SIP_HOST = "sip.e2e.invalid:5060";
/** The code the Twilio Verify fake approves; it refuses any other. */
export const TWILIO_VERIFY_CODE = "424242";
/** A number the Twilio Lookup fake calls an internet (VoIP) phone. Every other number is a mobile. */
export const TWILIO_LOOKUP_VOIP_NUMBER = "+14385550199";
export const POLAR_WEBHOOK_SECRET = "full-stack-e2e-polar-webhook-secret";
export const POLAR_EXTRA_NUMBERS_PRODUCT_ID = "e2e-extra-numbers-monthly";

const polarProductIds = Object.fromEntries(["STARTER", "GROWTH", "SCALE"].flatMap((tier) => ["MONTHLY", "ANNUAL"].map((interval) => [`POLAR_PARTNER_${tier}_${interval}_PRODUCT_ID`, `e2e-${tier.toLowerCase()}-${interval.toLowerCase()}`])));

export function fullStackEnvironment(baseURL: string, carrierRedirect: string): Record<string, string> {
  return {
    NODE_OPTIONS: `--import=${carrierRedirect}`,
    E2E_CARRIER_FAKE_URL: THIRD_PARTY_ORIGIN,
    DEPLOYMENT_MODE: "cloud",
    // Specs sign up and invite at example.invalid and example.test, which a production cloud build refuses otherwise.
    E2E_ALLOW_RESERVED_EMAIL: "true",
    PARTNER_SIGNUP: "open",
    PARTNER_BASE_DOMAIN: "partners.localhost",
    // The SMTP adapter always logs in, and Mailpit takes any login but refuses an empty one.
    SMTP_USERNAME: "full-stack-e2e",
    SMTP_PASSWORD: "full-stack-e2e",
    ...polarProductIds,
    // Polar is the fake in third-parties.ts. Only the extra numbers add-on's product is set, so no plan checkout opens.
    POLAR_ACCESS_TOKEN: "full-stack-e2e-polar-token",
    POLAR_ORGANIZATION_ID: "full-stack-e2e-polar-organization",
    POLAR_API_BASE_URL: `${THIRD_PARTY_ORIGIN}/polar`,
    POLAR_WEBHOOK_SECRET: POLAR_WEBHOOK_SECRET,
    POLAR_EXTRA_NUMBERS_PRODUCT_ID: POLAR_EXTRA_NUMBERS_PRODUCT_ID,
    OPENAI_PROJECT_ID: "proj_full_stack_e2e",
    NUMBER_CLAIM_TOKEN_SECRET: "full-stack-e2e-number-claim-secret-0123456789",
    NUMBER_TRIAL_MARK_SECRET: "full-stack-e2e-number-trial-mark-secret-0123456789",
    // Zadarma sells Serbia only, once TELEPHONY_NUMBERS sends Serbia to it, and the fake in third-parties.ts checks
    // its request signatures.
    TELEPHONY_NUMBERS: "RS:zadarma",
    ZADARMA_API_KEY,
    ZADARMA_API_SECRET,
    ZADARMA_DOCUMENTS_GROUP_ID,
    ZADARMA_SIP_HOST,
    TWILIO_ACCOUNT_SID: `AC${"e2e0".repeat(8)}`,
    TWILIO_AUTH_TOKEN,
    TWILIO_SIP_TRUNK_SID: TWILIO_TRUNK_SID,
    // The phone step texts its code through Twilio Verify, and asks Twilio Lookup for the line type: both fakes.
    TWILIO_VERIFY_SERVICE_SID: `VA${"e2e0".repeat(8)}`,
    TWILIO_SMS_WEBHOOK_URL: `${baseURL}/api/webhooks/twilio/sms`,
    TWILIO_STATUS_CALLBACK_URL: `${baseURL}/api/webhooks/twilio/status`,
    // A French business registers with the Twilio fake for its number (number-registration.e2e.ts).
    NUMBER_REGISTRATION_COUNTRIES: "FR",
    TWILIO_REGULATORY_EMAIL: "numbers@example.invalid",
    CALENDLY_CLIENT_ID: "full-stack-e2e-calendly-client",
    CALENDLY_CLIENT_SECRET: "full-stack-e2e-calendly-secret",
    CALENDLY_REDIRECT_URI: `${baseURL}/api/calendar/calendly/callback`,
    CALENDLY_WEBHOOK_SIGNING_KEY: "full-stack-e2e-calendly-signing-key",
    CALENDLY_PLACEHOLDER_EMAIL_DOMAIN: "example.invalid",
    CALENDLY_API_URL: `${THIRD_PARTY_ORIGIN}/calendly-api`,
    CALENDLY_AUTH_URL: `${THIRD_PARTY_ORIGIN}/calendly-auth`,
    FIRECRAWL_API_KEY: "full-stack-e2e-firecrawl-key",
    FIRECRAWL_BASE_URL: `${THIRD_PARTY_ORIGIN}/firecrawl`,
    // The fake sites have no sitemaps to read, so a read goes straight to the Firecrawl fake's crawl.
    WEBSITE_SITEMAPS: "off",
    AI_EMBEDDING_API_KEY: "full-stack-e2e-embedding-key",
    AI_EMBEDDING_BASE_URL: `${THIRD_PARTY_ORIGIN}/openai/v1`,
    // The fixture in widget-provider.ts accepts only this key, never a live one.
    AI_CHAT_API_KEY: "local-widget-certification",
    AI_CHAT_BASE_URL: "http://127.0.0.1:18090/v1",
    AI_CHAT_MODEL: "release-e2e-fixture",
  };
}
