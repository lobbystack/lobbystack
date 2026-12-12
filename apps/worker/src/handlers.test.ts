import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";
import { vi } from "vitest";

import type { JobEnvelope } from "@lobbystack/contracts";
import { billingCheckoutLeaseEndsAt, claimBillingCheckoutRequest, countPublishableOutboxMessages, deferBillingCheckoutRequest, deleteCallRecordingForRetention, deleteSentProductEventsBefore, deliverOutbound, expireProspectDemos, generateAffiliatePayoutRun, loadBillingCheckoutRequest, loadBillingUsageEvent, loadPendingProductEvents, markBillingCheckoutCreated, markBillingCheckoutFailed, markBillingUsageSynced, loadLiveCallForPricing, recordCallProviderPricing, recordProductEvent, recordSmsProviderPricing, reconcileBillingProviderEvent, runPrivacyRetentionSweep } from "@lobbystack/domain";
import { queueDailyOperatorSummaries, queuePlanReminderEmail, queueWelcomeEmail } from "@lobbystack/domain";
import { NUMBER_ORDER_MAX_WAIT_MS, claimNumberProvisioning, completeNumberProvisioning, deferNumberProvisioning, failNumberProvisioning, numberProvisioningLeaseEndsAt } from "@lobbystack/domain";
import { PolarRequestError } from "@lobbystack/providers/polar/polarBilling";
import { CarrierNumberMissingError, NumberOrderPendingError } from "@lobbystack/providers/telephony/types";
import { brandForEmail, businessExists, businessGetsHostEmails, forgetCachedBrands, marketingEmailRecipient, readMarketingUnsubscribeToken, loadNumberReleaseEmail, loadNumberTrialEmail, queueNumberWaitlistEmails, type Brand } from "@lobbystack/domain";
import { advancePartnerLifecycles, claimPartnerCheckoutRequest, deferPartnerCheckoutRequest, keepPartnerTrialNumber, loadPartnerCheckoutRequest, loadPoolUsageEvent, markPartnerCheckoutCreated, markPartnerCheckoutFailed, partnerCheckoutLeaseEndsAt, PartnerLifecycleError, reconcilePartnerTier, settleExtraNumberCharges, settlePartnerNumberCharges, extraNumbersSubscriptionChange, loadExtraNumbersCheckoutRequest, syncPolarBilling } from "@lobbystack/domain";
import { checkPartnerCustomDomains, provisionPartnerCustomDomain, removePartnerCustomHostname, syncBusinessOverage } from "@lobbystack/domain";
import { FakeCustomHostnames, FakeTxtRecords } from "@lobbystack/providers/customHostnames/fakeCustomHostnames";
import { FakeStripeConnect } from "@lobbystack/providers/stripe/fakeStripeConnect";
import { SmtpEmailProvider } from "@lobbystack/providers/email/smtp";
import { createTelephony } from "@lobbystack/providers/telephony/registry";
import { createTwilioCarrier } from "@lobbystack/providers/twilio/twilioCarrier";

vi.mock("@lobbystack/domain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lobbystack/domain")>();
  return {
    ...actual,
    billingCheckoutLeaseEndsAt: vi.fn(),
    claimBillingCheckoutRequest: vi.fn(),
    claimPartnerCheckoutRequest: vi.fn(),
    deferBillingCheckoutRequest: vi.fn(),
    deferPartnerCheckoutRequest: vi.fn(),
    loadPartnerCheckoutRequest: vi.fn(),
    markPartnerCheckoutCreated: vi.fn(),
    markPartnerCheckoutFailed: vi.fn(),
    partnerCheckoutLeaseEndsAt: vi.fn(),
    reconcilePartnerTier: vi.fn(),
    keepPartnerTrialNumber: vi.fn(async () => false),
    settlePartnerNumberCharges: vi.fn(),
    settleExtraNumberCharges: vi.fn(),
    syncPolarBilling: vi.fn(),
    loadExtraNumbersCheckoutRequest: vi.fn(),
    extraNumbersSubscriptionChange: vi.fn(),
    advancePartnerLifecycles: vi.fn(),
    provisionPartnerCustomDomain: vi.fn(),
    checkPartnerCustomDomains: vi.fn(),
    removePartnerCustomHostname: vi.fn(),
    deliverOutbound: vi.fn(),
    expireProspectDemos: vi.fn(),
    generateAffiliatePayoutRun: vi.fn(),
    loadBillingCheckoutRequest: vi.fn(),
    loadBillingUsageEvent: vi.fn(),
    // Usage draws on no partner's pool unless a test says otherwise.
    loadPoolUsageEvent: vi.fn(async () => null),
    // Nor owes a partner's Stripe for a business's overage.
    syncBusinessOverage: vi.fn(async () => "none"),
    loadPendingProductEvents: vi.fn(),
    markBillingUsageSynced: vi.fn(),
    markBillingCheckoutCreated: vi.fn(),
    markBillingCheckoutFailed: vi.fn(),
    queueWelcomeEmail: vi.fn(),
    queuePlanReminderEmail: vi.fn(),
    claimNumberProvisioning: vi.fn(),
    numberProvisioningLeaseEndsAt: vi.fn(),
    countPublishableOutboxMessages: vi.fn(),
    deleteCallRecordingForRetention: vi.fn(),
    deleteSentProductEventsBefore: vi.fn(),
    queueDailyOperatorSummaries: vi.fn(),
    completeNumberProvisioning: vi.fn(),
    failNumberProvisioning: vi.fn(),
    deferNumberProvisioning: vi.fn(),
    recordCallProviderPricing: vi.fn(),
    loadLiveCallForPricing: vi.fn(),
    recordProductEvent: vi.fn(),
    recordSmsProviderPricing: vi.fn(),
    reconcileBillingProviderEvent: vi.fn(),
    runPrivacyRetentionSweep: vi.fn(),
    brandForEmail: vi.fn(actual.brandForEmail),
    loadNumberReleaseEmail: vi.fn(),
    loadNumberTrialEmail: vi.fn(),
    sweepNumberTrial: vi.fn(async () => ({ ended: false, emails: [] })),
    sweepNumberReleases: vi.fn(async () => 0),
    refreshStaleRefusedCallForwards: vi.fn(async () => 0),
    queueNumberWaitlistEmails: vi.fn(async () => 0),
    // Every business here is direct unless a test says otherwise.
    businessGetsHostEmails: vi.fn(async () => true),
    // And still exists.
    businessExists: vi.fn(async () => true),
    // Every marketing email goes to someone who never unsubscribed unless a test says otherwise.
    marketingEmailRecipient: vi.fn(async () => ({ userId: "7d0c2a51-1f7b-4bd4-9c43-2d1e3f4a5b6c", unsubscribed: false })),
  };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // Back to the real brand lookup, with nothing cached, for the next test.
  vi.mocked(brandForEmail).mockReset();
  vi.mocked(loadPoolUsageEvent).mockResolvedValue(null);
  vi.mocked(syncBusinessOverage).mockResolvedValue("none");
  forgetCachedBrands();
});

/** A database whose deployment_branding row holds this saved name, as the worker role reads it. */
/** The worker role's database: deployment_branding's saved row, and businesses with no partner. */
function savedBranding(appName: string | null) {
  return { select: () => ({ from: () => ({ limit: async () => (appName ? [{ appName, logoVersion: "abc" }] : []) }) }), execute: async () => ({ rows: [{ partner_id: null }] }) } as never;
}

import { queueForJobType } from "@lobbystack/contracts";
import { handleJob } from "./handlers";

function billingJob(payload: Record<string, unknown>): JobEnvelope {
  return {
    jobId: randomUUID(),
    type: "billing.syncUsage",
    queue: "critical",
    businessId: randomUUID(),
    payload,
    trace: {},
    idempotencyKey: `test:${randomUUID()}`,
    scheduled: false,
  };
}

function notificationJob(payload: Record<string, unknown>): JobEnvelope {
  return {
    jobId: randomUUID(),
    type: "notification.dispatch",
    queue: "default",
    businessId: randomUUID(),
    payload,
    trace: {},
    idempotencyKey: `test:${randomUUID()}`,
    scheduled: false,
  };
}

function pricingJob(type: "sms.syncPrice" | "call.syncPrice", payload: Record<string, unknown>): JobEnvelope {
  return {
    jobId: randomUUID(),
    type,
    queue: "critical",
    businessId: randomUUID(),
    payload,
    trace: {},
    idempotencyKey: `test:${randomUUID()}`,
    scheduled: false,
  };
}

describe("worker handlers", () => {
  it.each(["verify_email", "password_reset", "passkey_added", "existing_account"])("fails %s delivery when SMTP is missing", async template => {
    await expect(handleJob({ jobId: randomUUID(), businessId: null, type: "email.send", queue: "default", payload: { template }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: undefined as never } })).rejects.toThrow("SMTP configuration");
  });
  it("drops a founder's check-in scheduled before it was removed, and the email one queued", async () => {
    const businessId = randomUUID();
    const sendTemplate = vi.fn();
    const job = { jobId: randomUUID(), type: "onboarding.sendFollowup" as const, queue: "default" as const, businessId, payload: {}, trace: {}, idempotencyKey: `onboarding-followup:${businessId}`, scheduled: false };
    await expect(handleJob(job, { domain: { db: undefined as never }, email: { sendTemplate } })).resolves.toEqual({ status: "skipped" });
    const queued = { template: "onboarding_followup", to: "owner@example.test", from: "Raphael <raphael@lobbystack.com>", subject: "Acme's agent hasn't had a real conversation yet", variables: { businessName: "Acme" }, brand: { kind: "host" }, replyTo: null };
    await expect(handleJob({ jobId: randomUUID(), businessId, type: "email.send", queue: "default", payload: queued, trace: {}, idempotencyKey: `onboarding-followup:${businessId}:email`, scheduled: false }, { domain: { db: undefined as never }, email: { sendTemplate } })).resolves.toMatchObject({ status: "skipped" });
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(queueWelcomeEmail).not.toHaveBeenCalled();
  });
  it("queues the welcome email through the domain, waits on a number being set up, and skips it without SMTP", async () => {
    const businessId = randomUUID(); const domain = { db: undefined as never };
    const retryAt = new Date("2026-11-10T12:00:30Z");
    vi.mocked(queueWelcomeEmail).mockResolvedValueOnce({ status: "queued" }).mockResolvedValueOnce({ status: "skipped" }).mockResolvedValueOnce({ status: "waiting", retryAt });
    const job = { jobId: randomUUID(), type: "onboarding.sendWelcome" as const, queue: "default" as const, businessId, payload: {}, trace: {}, idempotencyKey: `onboarding-welcome:${businessId}`, scheduled: false };
    await expect(handleJob(job, { domain })).resolves.toEqual({ status: "skipped" });
    expect(queueWelcomeEmail).not.toHaveBeenCalled();
    await expect(handleJob(job, { domain, email: { sendTemplate: vi.fn() } })).resolves.toEqual({ status: "completed", entityId: businessId });
    expect(queueWelcomeEmail).toHaveBeenCalledWith(domain, { businessId });
    await expect(handleJob(job, { domain, email: { sendTemplate: vi.fn() } })).resolves.toEqual({ status: "skipped", entityId: businessId });
    await expect(handleJob(job, { domain, email: { sendTemplate: vi.fn() } })).resolves.toEqual({ status: "deferred", entityId: businessId, retryAt });
  });
  it("queues the plan reminder through the domain, and skips it without SMTP or when the domain does", async () => {
    const businessId = randomUUID(); const domain = { db: undefined as never };
    vi.mocked(queuePlanReminderEmail).mockResolvedValueOnce({ status: "queued" }).mockResolvedValueOnce({ status: "skipped" });
    const job = { jobId: randomUUID(), type: "onboarding.sendPlanReminder" as const, queue: "default" as const, businessId, payload: {}, trace: {}, idempotencyKey: `onboarding-plan-reminder:${businessId}`, scheduled: false };
    await expect(handleJob(job, { domain })).resolves.toEqual({ status: "skipped" });
    expect(queuePlanReminderEmail).not.toHaveBeenCalled();
    await expect(handleJob(job, { domain, email: { sendTemplate: vi.fn() } })).resolves.toEqual({ status: "completed", entityId: businessId });
    expect(queuePlanReminderEmail).toHaveBeenCalledWith(domain, { businessId, reminder: "first" });
    await expect(handleJob(job, { domain, email: { sendTemplate: vi.fn() } })).resolves.toEqual({ status: "skipped", entityId: businessId });
    // The second job names itself in its payload.
    vi.mocked(queuePlanReminderEmail).mockResolvedValueOnce({ status: "queued" });
    await expect(handleJob({ ...job, payload: { reminder: "second" }, idempotencyKey: `onboarding-plan-reminder:${businessId}:second` }, { domain, email: { sendTemplate: vi.fn() } })).resolves.toEqual({ status: "completed", entityId: businessId });
    expect(queuePlanReminderEmail).toHaveBeenLastCalledWith(domain, { businessId, reminder: "second" });
  });
  it("sends an email queued before payloads carried a brand exactly as one queued under a brand, LobbyStack included", async () => {
    vi.stubEnv("APP_BASE_URL", "https://app.example.test");
    vi.stubEnv("EMAIL_REPLY_TO", "support@example.test");
    const warn = vi.spyOn(console, "warn");
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    const send = (payload: Record<string, unknown>) => handleJob({ jobId: randomUUID(), businessId: null, type: "email.send", queue: "default", payload, trace: {}, idempotencyKey: "auth-email:verification-code:user:1", scheduled: false }, { domain: { db: savedBranding("Saved Desk") }, email });
    // Before: each producer wrote the subject. Now: the worker writes it under the brand.
    const pairs = [
      [{ template: "verify_email", to: "owner@example.test", subject: "Your LobbyStack verification code", variables: { code: "123456" } }, { template: "verify_email", to: "owner@example.test", variables: { code: "123456" }, brand: { kind: "host" }, replyTo: null }],
      [{ invitationId: "i-1", email: "teammate@example.test", token: "t", template: "invitation", url: "https://app.example.test/accept-invite?token=t" }, { invitationId: "i-1", email: "teammate@example.test", token: "t", template: "invitation", url: "https://app.example.test/accept-invite?token=t", brand: { kind: "business", businessId: randomUUID() }, replyTo: null }],
      [{ template: "verify_email", to: "owner@example.test", subject: "Confirm your LobbyStack email change", variables: { url: "https://app.example.test/api/auth/verify-email?token=t" } }, { template: "verify_email", to: "owner@example.test", variables: { url: "https://app.example.test/api/auth/verify-email?token=t", purpose: "email_change" }, brand: { kind: "host" }, replyTo: null }],
    ] as const;
    for (const [legacy, branded] of pairs) {
      await send(legacy);
      await send(branded);
    }
    const sent = sendMail.mock.calls.map((call) => call[0]);
    for (let index = 0; index < sent.length; index += 2) expect(sent[index + 1]).toEqual(sent[index]);
    const [code, , invitation, , change] = sent;
    expect(code).toMatchObject({ from: "LobbyStack <no-reply@example.test>", replyTo: "support@example.test", subject: "Your LobbyStack verification code", text: "Your LobbyStack email verification code is: 123456. It expires in 10 minutes." });
    expect(code.html).toContain('aria-label="LobbyStack"');
    expect(invitation).toMatchObject({ to: "teammate@example.test", subject: "Join the LobbyStack team", text: expect.stringContaining("Accept the invitation: https://app.example.test/accept-invite?token=t") });
    expect(change.subject).toBe("Confirm your LobbyStack email change");
    // The saved branding was read, and the deployment's own name stays out of the host's emails.
    for (const message of sent) expect(JSON.stringify(message)).not.toContain("Saved Desk");
    expect(warn).not.toHaveBeenCalled();
  });

  it("sends the release and delete notes only on email.sendNotice, which a worker before them doesn't route", async () => {
    const partner: Brand = { kind: "partner", partnerId: "partner-1", name: "Bright Desk", logoUrl: null, faviconUrl: null, color: null, origin: "https://bright.example.test", links: { website: null, terms: null, privacy: null, support: null }, email: { fromName: "Bright Desk", fromAddress: "no-reply@bright.example.test", replyTo: "help@bright.example.test" } };
    vi.mocked(brandForEmail).mockResolvedValue(partner);
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    const payload = { email: "owner@example.test", template: "business_deleted", variables: { businessName: "Harbor Dental" }, brand: { kind: "partner", partnerId: "partner-1" }, replyTo: null };
    await handleJob({ jobId: randomUUID(), businessId: null, type: "email.sendNotice", queue: "default", payload, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: undefined as never }, email });
    expect(sendMail.mock.lastCall?.[0]).toMatchObject({ to: "owner@example.test", subject: "Bright Desk deleted Harbor Dental" });
    expect(queueForJobType["email.sendNotice"]).toBe("default");
  });

  it("stops retrying an email whose sender the mail provider refuses for good", async () => {
    const error = Object.assign(new Error("Message failed: 550 This API key is not authorized to send emails from receptionistportal.com"), { responseCode: 550, code: "EENVELOPE" });
    const email = { sendTemplate: vi.fn().mockRejectedValue(error) };
    const job = { jobId: randomUUID(), businessId: null, type: "email.send" as const, queue: "default" as const, payload: { template: "verify_email", to: "owner@example.test", variables: { code: "123456" }, brand: { kind: "host" }, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false };
    await expect(handleJob(job, { domain: { db: savedBranding(null) }, email })).rejects.toMatchObject({ name: "UnrecoverableError", message: expect.stringContaining("receptionistportal.com") });
  });

  it("finishes an email the mail provider refuses for its recipient, without retrying or reporting it", async () => {
    // As nodemailer reports a message whose only recipient is on a reserved test domain.
    const error = Object.assign(new Error("Can't send mail - all recipients were rejected: 550 5.1.10 Recipient address rejected"), { code: "EENVELOPE", response: "550 5.1.10 Recipient address rejected", responseCode: 550, command: "RCPT TO", rejected: ["owner@example.com"] });
    const email = { sendTemplate: vi.fn().mockRejectedValue(error) };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const job = { jobId: randomUUID(), businessId: null, type: "email.send" as const, queue: "default" as const, payload: { template: "verify_email", to: "owner@example.com", variables: { code: "123456" }, brand: { kind: "host" }, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false };
    await expect(handleJob(job, { domain: { db: savedBranding(null) }, email })).resolves.toEqual({ status: "skipped" });
    expect(email.sendTemplate).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: "email.recipient_rejected", template: "verify_email", code: 550 }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("example.com");
    expect(errorLog).not.toHaveBeenCalled();
    warn.mockRestore();
    errorLog.mockRestore();
  });

  it("still reports a permanent rejection that isn't about the recipient", async () => {
    const error = Object.assign(new Error("Invalid login: 535 5.7.8 Authentication credentials invalid"), { code: "EAUTH", response: "535 5.7.8 Authentication credentials invalid", responseCode: 535, command: "AUTH PLAIN" });
    const email = { sendTemplate: vi.fn().mockRejectedValue(error) };
    const job = { jobId: randomUUID(), businessId: null, type: "email.send" as const, queue: "default" as const, payload: { template: "verify_email", to: "owner@example.test", variables: { code: "123456" }, brand: { kind: "host" }, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false };
    await expect(handleJob(job, { domain: { db: savedBranding(null) }, email })).rejects.toMatchObject({ name: "UnrecoverableError", message: expect.stringContaining("Authentication credentials invalid") });
  });

  it("still retries a temporary SMTP rejection", async () => {
    const error = Object.assign(new Error("Try again later"), { responseCode: 451 });
    const email = { sendTemplate: vi.fn().mockRejectedValue(error) };
    const job = { jobId: randomUUID(), businessId: null, type: "email.send" as const, queue: "default" as const, payload: { template: "verify_email", to: "owner@example.test", variables: { code: "123456" }, brand: { kind: "host" }, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false };
    await expect(handleJob(job, { domain: { db: savedBranding(null) }, email })).rejects.toBe(error);
  });

  it("writes an email under the brand it reads when it sends: name, links, sender and Reply-To", async () => {
    const businessId = randomUUID();
    const partner: Brand = { kind: "partner", partnerId: "partner-1", name: "Bright Desk", logoUrl: null, faviconUrl: null, color: null, origin: "https://bright.example.test", links: { website: null, terms: null, privacy: null, support: null }, email: { fromName: "Bright Desk", fromAddress: "no-reply@bright.example.test", replyTo: "help@bright.example.test" } };
    vi.mocked(brandForEmail).mockResolvedValue(partner);
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    const send = (payload: Record<string, unknown>) => handleJob({ jobId: randomUUID(), businessId, type: "email.send", queue: "default", payload, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: undefined as never }, email });
    // Queued with the host's link; the business's brand moved since.
    await send({ invitationId: randomUUID(), email: "teammate@example.test", token: "t", template: "invitation", url: "https://app.example.test/accept-invite?token=t", brand: { kind: "business", businessId }, replyTo: null });
    expect(sendMail.mock.lastCall?.[0]).toMatchObject({
      from: '"Bright Desk" <no-reply@bright.example.test>',
      replyTo: "help@bright.example.test",
      subject: "Join the Bright Desk team",
      text: expect.stringContaining("Accept the invitation: https://bright.example.test/accept-invite?token=t"),
    });
    await send({ template: "operator_alert", to: "operator@example.test", subject: "Alert", variables: { message: "Hi" }, brand: { kind: "business", businessId }, replyTo: "owner@example.test" });
    expect(sendMail.mock.lastCall?.[0]).toMatchObject({ replyTo: "owner@example.test", text: "Hi" });
  });

  it("sends a partner's team invitation under the partner's name, from the partner base domain, linking to its subdomain", async () => {
    vi.stubEnv("APP_BASE_URL", "https://app.example.test");
    vi.stubEnv("PARTNER_BASE_DOMAIN", "portal.example.test");
    const partnerId = randomUUID();
    const row = { name: "Bright Desk", slug: "bright", subdomain: "bright.portal.example.test", logo_version: null, favicon_version: null, brand_color: null, terms_url: null, privacy_url: null, support_url: null, support_email: "help@bright.example.test" };
    const execute = vi.fn().mockResolvedValue({ rows: [row] });
    const db = { select: () => ({ from: () => ({ limit: async () => [] }) }), execute } as never;
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    // The payload invitePartnerMember queues: no business, the partner's brand, and a link on the host's domain.
    const send = () => handleJob({ jobId: randomUUID(), businessId: null, type: "email.send", queue: "default", payload: { invitationId: randomUUID(), email: "teammate@example.test", template: "invitation", url: "https://app.example.test/partner/accept-invite?token=t", brand: { kind: "partner", partnerId }, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db }, email });
    await send();
    expect(sendMail.mock.lastCall?.[0]).toMatchObject({
      to: "teammate@example.test",
      from: '"Bright Desk" <no-reply@portal.example.test>',
      replyTo: "help@bright.example.test",
      subject: "Join the Bright Desk team",
      text: expect.stringContaining("Accept the invitation: https://bright.portal.example.test/partner/accept-invite?token=t"),
    });
    // A partner with no subdomain yet keeps the host's domain, and no Reply-To without a support email.
    forgetCachedBrands();
    execute.mockResolvedValue({ rows: [{ ...row, subdomain: null, support_email: null }] });
    await send();
    expect(sendMail.mock.lastCall?.[0].text).toContain("Accept the invitation: https://app.example.test/partner/accept-invite?token=t");
    expect(sendMail.mock.lastCall?.[0].replyTo).toBeUndefined();
  });

  it("drops an email queued for a business deleted since, rather than sending it under the host brand", async () => {
    const sendTemplate = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const businessId = randomUUID();
    vi.mocked(businessExists).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    const send = (input: { jobBusinessId: string | null; brand: unknown }) => handleJob({ jobId: randomUUID(), businessId: input.jobBusinessId, type: "email.send", queue: "default", payload: { invitationId: randomUUID(), email: "owner@example.test", token: "t", template: "invitation", url: "https://app.example.test/accept-invite?token=t", brand: input.brand, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: undefined as never }, email: { sendTemplate } });
    // The owner invitation a partner's business queued, under the business's brand, and an email about it under the host's.
    await expect(send({ jobBusinessId: businessId, brand: { kind: "business", businessId } })).resolves.toEqual({ status: "skipped", entityId: businessId });
    await expect(send({ jobBusinessId: businessId, brand: { kind: "host" } })).resolves.toEqual({ status: "skipped", entityId: businessId });
    expect(vi.mocked(businessExists).mock.calls).toEqual([[undefined, businessId], [undefined, businessId]]);
    expect(brandForEmail).not.toHaveBeenCalled();
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  it("refuses a brand reference it can't read rather than sending under the host brand", async () => {
    const sendTemplate = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const send = (brand: unknown) => handleJob({ jobId: randomUUID(), businessId: null, type: "email.send", queue: "default", payload: { template: "verify_email", to: "owner@example.test", variables: { code: "1" }, brand, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: savedBranding(null) }, email: { sendTemplate } });
    await expect(send({ kind: "business" })).rejects.toThrow("Unknown email brand");
    await expect(send({ kind: "reseller", resellerId: "r-1" })).rejects.toThrow("Unknown email brand");
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  it("keeps an email under a business's brand queued while the brand can't be read, and sends a host email under the environment's", async () => {
    vi.stubEnv("BRAND_APP_NAME", "Front Desk");
    vi.mocked(brandForEmail).mockRejectedValue(new Error("database unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sendTemplate = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const businessId = randomUUID();
    const send = (brand: unknown) => handleJob({ jobId: randomUUID(), businessId, type: "email.send", queue: "default", payload: { template: "operator_alert", to: "operator@example.test", subject: "Alert", variables: { message: "Hi" }, brand, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: undefined as never }, email: { sendTemplate } });
    await expect(send({ kind: "business", businessId })).rejects.toThrow("database unavailable");
    await expect(send({ kind: "partner", partnerId: "partner-1" })).rejects.toThrow("database unavailable");
    expect(sendTemplate).not.toHaveBeenCalled();
    await expect(send({ kind: "host" })).resolves.toEqual({ status: "completed" });
    expect(sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ brand: expect.objectContaining({ kind: "host", name: "Front Desk" }) }));
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("links a number release email to the plan page on the host brand's origin, from LobbyStack and not the founder", async () => {
    vi.stubEnv("APP_BASE_URL", "https://app.example.test/");
    const businessId = randomUUID(); const phoneNumberId = randomUUID();
    vi.mocked(loadNumberReleaseEmail).mockResolvedValue({ to: "owner@example.test", locale: "en", firstName: "Sam", number: "+14165550199", timezone: "UTC" } as never);
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    await handleJob({ jobId: randomUUID(), businessId, type: "phoneNumber.releaseEmail", queue: "default", payload: { phoneNumberId, kind: "release_soon", releaseAt: "2026-11-08T00:00:00.000Z" }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: savedBranding("Saved Desk") }, email });
    const sent = sendMail.mock.lastCall?.[0];
    expect(sent).toMatchObject({ from: "LobbyStack <no-reply@example.test>", subject: "We release +14165550199 on November 8" });
    expect(sent.text).toContain("Keep my number: https://app.example.test/workspace/billing\n\nLobbyStack");
    expect(sent.text).not.toContain("Raphael");
    expect(sent.html).not.toContain("Raphael");
  });

  it("queues the number waitlist emails on the hourly number trial sweep", async () => {
    const businessId = randomUUID();
    const domain = { db: savedBranding(null) };
    vi.mocked(queueNumberWaitlistEmails).mockResolvedValueOnce(0);
    await expect(handleJob({ jobId: randomUUID(), businessId, type: "numberTrial.sweep", queue: "maintenance", payload: {}, trace: {}, idempotencyKey: randomUUID(), scheduled: true, recurring: true }, { domain })).resolves.toEqual({ status: "skipped", entityId: businessId });
    vi.mocked(queueNumberWaitlistEmails).mockResolvedValueOnce(1);
    await expect(handleJob({ jobId: randomUUID(), businessId, type: "numberTrial.sweep", queue: "maintenance", payload: {}, trace: {}, idempotencyKey: randomUUID(), scheduled: true, recurring: true }, { domain })).resolves.toEqual({ status: "completed", entityId: businessId });
    expect(queueNumberWaitlistEmails).toHaveBeenCalledWith(domain, { businessId });
  });

  it("sends a trial email from LobbyStack", async () => {
    const businessId = randomUUID(); const trialId = randomUUID();
    vi.mocked(loadNumberTrialEmail).mockResolvedValue({ to: "owner@example.test", locale: "en", firstName: "Sam", businessName: "Acme", trialNumber: "+14165550123", forwardTo: null, endsAt: new Date("2026-11-10T05:00:00Z"), callsAnswered: 3, timezone: "UTC" } as never);
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    await expect(handleJob({ jobId: randomUUID(), businessId, type: "numberTrial.sendEmail", queue: "default", payload: { trialId, email: "day13" }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: savedBranding("Saved Desk") }, email })).resolves.toMatchObject({ status: "completed" });
    const sent = sendMail.mock.lastCall?.[0];
    expect(sent).toMatchObject({ from: "LobbyStack <no-reply@example.test>", to: "owner@example.test" });
    expect(sent.text.trimEnd().endsWith("LobbyStack")).toBe(true);
  });

  it("sends the welcome email from LobbyStack, with replies going to the shared inbox", async () => {
    vi.stubEnv("EMAIL_REPLY_TO", "support@example.test");
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    const payload = { template: "welcome", to: "owner@example.test", subject: "Welcome to LobbyStack, Ryan", variables: { locale: "en", firstName: "Ryan", businessName: "Metroprint", goal: "", number: "", url: "https://app.example.test/?setup=phoneNumber" }, brand: { kind: "host" }, replyTo: null };
    await handleJob({ jobId: randomUUID(), businessId: randomUUID(), type: "email.send", queue: "default", payload, trace: {}, idempotencyKey: "onboarding-welcome:x:email", scheduled: false }, { domain: { db: savedBranding("Saved Desk") }, email });
    expect(sendMail.mock.lastCall?.[0]).toMatchObject({ from: "LobbyStack <no-reply@example.test>", replyTo: "support@example.test", subject: "Welcome to LobbyStack, Ryan", text: expect.stringContaining("Answer my missed calls: https://app.example.test/?setup=phoneNumber") });
  });

  describe("marketing emails", () => {
    const userId = "7d0c2a51-1f7b-4bd4-9c43-2d1e3f4a5b6c";
    const workerDb = savedBranding(null);
    const welcome = { template: "welcome", to: "Owner@Example.test", subject: "Welcome to LobbyStack", variables: { locale: "fr", firstName: "Ryan", businessName: "Metroprint", goal: "", number: "", url: "https://app.example.test/?setup=phoneNumber" }, brand: { kind: "host" }, replyTo: null };
    const reminder = { template: "plan_reminder", to: "owner@example.test", variables: { locale: "en", kind: "second", firstName: "Ryan", businessName: "Metroprint", number: "+15550100123", url: "https://app.example.test/onboarding/plan" }, brand: { kind: "host" }, replyTo: null };
    function provider() {
      const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
      return { sendMail, email: new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never) };
    }
    const send = (payload: Record<string, unknown>, email: Pick<SmtpEmailProvider, "sendTemplate">, businessId = randomUUID()) => handleJob({ jobId: randomUUID(), businessId, type: "email.send", queue: "default", payload, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: workerDb }, email });

    it("send the welcome and the plan reminders with the recipient's own one-click unsubscribe and footer link", async () => {
      vi.stubEnv("APP_BASE_URL", "https://app.example.test");
      const { sendMail, email } = provider();
      await expect(send(welcome, email)).resolves.toEqual({ status: "completed" });
      expect(marketingEmailRecipient).toHaveBeenLastCalledWith(workerDb, "Owner@Example.test");
      const sent = sendMail.mock.lastCall?.[0] as { headers: Record<string, string>; text: string; html: string };
      expect(sent.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
      const oneClick = /^<(https:\/\/app\.example\.test\/api\/email\/unsubscribe\?token=(.+))>$/.exec(sent.headers["List-Unsubscribe"]!);
      expect(oneClick).not.toBeNull();
      expect(readMarketingUnsubscribeToken(decodeURIComponent(oneClick![2]!))).toEqual({ userId });
      // The footer opens the page in the recipient's language.
      expect(sent.text).toMatch(/\n\nSe désabonner : https:\/\/app\.example\.test\/fr\/unsubscribe\/v1\.[^\s]+$/);
      expect(sent.html).toContain(">Se désabonner</a>");
      await expect(send(reminder, email)).resolves.toEqual({ status: "completed" });
      expect((sendMail.mock.lastCall?.[0] as { headers: Record<string, string> }).headers["List-Unsubscribe"]).toMatch(/^<https:\/\/app\.example\.test\/api\/email\/unsubscribe\?token=/);
    });

    it("skip a marketing email to someone who unsubscribed, or to an address nobody has, whenever it was queued", async () => {
      const { sendMail, email } = provider();
      const businessId = randomUUID();
      vi.mocked(marketingEmailRecipient).mockResolvedValueOnce({ userId, unsubscribed: true });
      await expect(send(welcome, email, businessId)).resolves.toEqual({ status: "skipped", entityId: businessId });
      vi.mocked(marketingEmailRecipient).mockResolvedValueOnce({ userId, unsubscribed: true });
      await expect(send(reminder, email, businessId)).resolves.toEqual({ status: "skipped", entityId: businessId });
      vi.mocked(marketingEmailRecipient).mockResolvedValueOnce(null);
      await expect(send(reminder, email, businessId)).resolves.toEqual({ status: "skipped", entityId: businessId });
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("record the number waitlist email once it goes out, with its country and no address", async () => {
      const { sendMail, email } = provider();
      const businessId = randomUUID();
      const waitlist = { template: "number_waitlist", to: "owner@example.test", variables: { locale: "es", firstName: "Lucía", countryCode: "MX", url: "https://app.example.test/agents/primary/channels/phone" }, brand: { kind: "host" }, replyTo: null };
      await expect(send(waitlist, email, businessId)).resolves.toEqual({ status: "completed" });
      expect(sendMail.mock.lastCall?.[0]).toMatchObject({ to: "owner@example.test", subject: "Los números de teléfono ya están disponibles en México", headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
      expect(recordProductEvent).toHaveBeenCalledWith(expect.objectContaining({ db: workerDb }), expect.objectContaining({ name: "onboarding.number_waitlist_emailed", businessId, actorType: "worker", properties: { countryCode: "MX" } }));
      expect(JSON.stringify(vi.mocked(recordProductEvent).mock.lastCall)).not.toContain("owner@example.test");
      // Skipped for someone who unsubscribed, so nothing is recorded.
      vi.mocked(recordProductEvent).mockClear();
      vi.mocked(marketingEmailRecipient).mockResolvedValueOnce({ userId, unsubscribed: true });
      await expect(send(waitlist, email, businessId)).resolves.toEqual({ status: "skipped", entityId: businessId });
      expect(recordProductEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "onboarding.number_waitlist_emailed" }));
    });

    it("leave every other email as it was: no unsubscribe, and no opt-out check", async () => {
      const { sendMail, email } = provider();
      vi.mocked(marketingEmailRecipient).mockClear();
      await send({ template: "operator_alert", to: "owner@example.test", subject: "Missed call", variables: { message: "Call back +14165550100." }, brand: { kind: "host" }, replyTo: null }, email);
      const sent = sendMail.mock.lastCall?.[0] as { headers?: unknown; text: string };
      expect(sent.headers).toBeUndefined();
      expect(sent.text).not.toContain("Unsubscribe");
      expect(marketingEmailRecipient).not.toHaveBeenCalled();
    });
  });

  it("never sends the welcome email to a partner's business, even one queued already, while its own emails still go", async () => {
    const sendTemplate = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const businessId = randomUUID();
    const db = "worker-db" as never;
    vi.mocked(businessGetsHostEmails).mockResolvedValueOnce(false);
    vi.mocked(brandForEmail).mockResolvedValue({ kind: "partner", partnerId: randomUUID(), name: "Acme Reception", logoUrl: null, faviconUrl: null, color: null, origin: "https://acme.portal.example.test", links: { website: null, terms: null, privacy: null, support: null }, email: { fromName: "Acme Reception", fromAddress: "no-reply@portal.example.test", replyTo: null } });
    const send = (payload: Record<string, unknown>) => handleJob({ jobId: randomUUID(), businessId, type: "email.send", queue: "default", payload, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db }, email: { sendTemplate } });
    await expect(send({ template: "welcome", to: "owner@example.test", subject: "Welcome to LobbyStack", variables: { businessName: "Harbor Dental" }, brand: { kind: "host" }, replyTo: null })).resolves.toMatchObject({ status: "skipped" });
    expect(businessGetsHostEmails).toHaveBeenCalledWith(db, businessId);
    expect(sendTemplate).not.toHaveBeenCalled();
    await send({ template: "operator_alert", to: "owner@example.test", subject: "Missed call", variables: { message: "Call back +14165550100." }, brand: { kind: "business", businessId }, replyTo: null });
    expect(sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ template: "operator_alert", to: "owner@example.test" }));
  });
  it("sends a business's allowance alert to its owner under its partner's name, on its partner's domain, and none once the business is gone", async () => {
    const businessId = randomUUID();
    vi.mocked(brandForEmail).mockResolvedValue({ kind: "partner", partnerId: "partner-1", name: "Bright Desk", logoUrl: null, faviconUrl: null, color: null, origin: "https://bright.example.test", links: { website: null, terms: null, privacy: null, support: null }, email: { fromName: "Bright Desk", fromAddress: "no-reply@bright.example.test", replyTo: "help@bright.example.test" } });
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    // The payload queueBusinessAllowanceAlertsInTransaction queues when a call takes the business to 80% of its minutes.
    const variables = { locale: "en", firstName: "Mia", businessName: "Cedar Clinic", kind: "minutes", threshold: "80", used: "8", included: "10", overage: "on", capped: "", month: "October", url: "https://app.example.test/settings/usage" };
    const send = () => handleJob({ jobId: randomUUID(), businessId, type: "email.send", queue: "default", payload: { template: "business_allowance_alert", to: "mia@cedar.example.test", variables, brand: { kind: "business", businessId }, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: undefined as never }, email });
    await expect(send()).resolves.toEqual({ status: "completed" });
    expect(brandForEmail).toHaveBeenCalledWith(expect.anything(), { kind: "business", businessId });
    expect(sendMail.mock.lastCall?.[0]).toMatchObject({
      to: "mia@cedar.example.test",
      from: '"Bright Desk" <no-reply@bright.example.test>',
      replyTo: "help@bright.example.test",
      subject: "Cedar Clinic used 80% of this month's minutes",
      text: ["Hi Mia,", "", "Cedar Clinic used 8 of its 10 minutes for October.", "", "Past them, your agent keeps answering calls, and Bright Desk bills you for each extra minute.", "", "See your usage: https://bright.example.test/settings/usage", "", "Bright Desk"].join("\n"),
    });

    // A business deleted after it queued the alert has nobody left to tell.
    vi.mocked(businessExists).mockResolvedValueOnce(false);
    sendMail.mockClear();
    await expect(send()).resolves.toEqual({ status: "skipped", entityId: businessId });
    expect(sendMail).not.toHaveBeenCalled();
  });
  it("sends a partner's pool alert to its owner under the host's name, though a partner's business queued it, even one deleted since", async () => {
    vi.stubEnv("APP_BASE_URL", "https://app.example.test");
    vi.stubEnv("EMAIL_REPLY_TO", "support@example.test");
    const businessId = randomUUID();
    const partnerId = randomUUID();
    vi.mocked(businessGetsHostEmails).mockResolvedValue(false);
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    // The payload queuePartnerPoolAlertsInTransaction queues inside the business whose call crossed 80% of the pool.
    const variables = { locale: "en", firstName: "Ana", partnerName: "Acme Reception", kind: "minutes", threshold: "80", used: "200", included: "250", overage: "on", cap: "$50.00", month: "October", url: `https://app.example.test/partner/${partnerId}/billing` };
    // The alert is for the partner's people, so it never asks whether the business that queued it is still there.
    vi.mocked(businessExists).mockClear();
    await expect(handleJob({ jobId: randomUUID(), businessId, type: "email.send", queue: "default", payload: { template: "partner_pool_alert", to: "ana@acme.example.test", variables, brand: { kind: "host" }, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: savedBranding("Saved Desk") }, email })).resolves.toEqual({ status: "completed" });
    const sent = sendMail.mock.lastCall?.[0];
    expect(sent).toMatchObject({ to: "ana@acme.example.test", from: "LobbyStack <no-reply@example.test>", replyTo: "support@example.test", subject: "Your businesses used 80% of this month's minutes" });
    expect(sent.text).toBe([
      "Hi Ana,",
      "",
      "Acme Reception's businesses used 200 of the 250 minutes in your pool for October.",
      "",
      "Past the pool, they keep answering calls, and you pay your tier's overage rate for each extra minute, up to your $50.00 cap.",
      "",
      `Raise your cap or pick a bigger tier on the Billing page: https://app.example.test/partner/${partnerId}/billing`,
      "",
      "LobbyStack",
    ].join("\n"));
    expect(businessExists).not.toHaveBeenCalled();
    vi.mocked(businessGetsHostEmails).mockResolvedValue(true);
  });
  it("sends a partner's owner one business's allowance alert under the host's name, on the host's domain, and none once the business is gone", async () => {
    vi.stubEnv("APP_BASE_URL", "https://app.example.test");
    vi.stubEnv("EMAIL_REPLY_TO", "support@example.test");
    const businessId = randomUUID();
    const partnerId = randomUUID();
    vi.mocked(businessGetsHostEmails).mockResolvedValue(false);
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-id" });
    const email = new SmtpEmailProvider({ host: "localhost", port: 1025, secure: false, username: "", password: "", from: "LobbyStack <no-reply@example.test>" }, { sendMail } as never);
    // The payload queueBusinessAllowanceAlertsInTransaction queues for the partner when a call takes Cedar to all its minutes.
    const variables = { locale: "en", firstName: "Ana", businessName: "Cedar Clinic", kind: "minutes", threshold: "100", used: "10", included: "10", overage: "on", capped: "yes", month: "October", url: `https://app.example.test/partner/${partnerId}/businesses` };
    const send = () => handleJob({ jobId: randomUUID(), businessId, type: "email.send", queue: "default", payload: { template: "partner_business_allowance_alert", to: "ana@acme.example.test", variables, brand: { kind: "host" }, replyTo: null }, trace: {}, idempotencyKey: randomUUID(), scheduled: false }, { domain: { db: savedBranding("Saved Desk") }, email });
    await expect(send()).resolves.toEqual({ status: "completed" });
    expect(sendMail.mock.lastCall?.[0]).toMatchObject({
      to: "ana@acme.example.test",
      from: "LobbyStack <no-reply@example.test>",
      replyTo: "support@example.test",
      subject: "Cedar Clinic used all of its package's minutes",
      text: ["Hi Ana,", "", "Cedar Clinic used all 10 minutes in its package for October.", "", "Its agent keeps answering calls until its overage reaches the monthly cap you set, and you bill the business for each extra minute.", "", `Change its overage on the Businesses page: https://app.example.test/partner/${partnerId}/businesses`, "", "LobbyStack"].join("\n"),
    });

    // The alert is about the business, so once the business is deleted there's nothing left to tell its partner.
    vi.mocked(businessExists).mockResolvedValueOnce(false);
    sendMail.mockClear();
    await expect(send()).resolves.toEqual({ status: "skipped", entityId: businessId });
    expect(sendMail).not.toHaveBeenCalled();
    vi.mocked(businessGetsHostEmails).mockResolvedValue(true);
  });
  it("reconciles an owned Twilio number and puts it on the SIP trunk", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const phoneNumberId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("APP_BASE_URL", "https://app.example.test");
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
    vi.mocked(claimNumberProvisioning).mockResolvedValue({ id: claimId, e164: "+14165550199", selection: { countryCode: "CA", kind: "local" }, carrier: "twilio", countsForPartner: false, reservedAt: new Date(), providerOrderId: null });
    vi.mocked(completeNumberProvisioning).mockResolvedValue(phoneNumberId);
    const findOwnedPhoneNumber = vi.fn().mockResolvedValue({ providerPhoneId: "PN123", e164: "+14165550199" }); const purchasePhoneNumber = vi.fn();
    const addNumberToSipTrunk = vi.fn().mockResolvedValue(undefined);
    const result = await handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony: twilioTelephony({ findOwnedPhoneNumber, purchasePhoneNumber, addNumberToSipTrunk }) });
    expect(result).toEqual({ status: "completed", entityId: phoneNumberId });
    expect(purchasePhoneNumber).not.toHaveBeenCalled();
    expect(addNumberToSipTrunk).toHaveBeenCalledWith({ trunkSid: "TK123", providerPhoneId: "PN123" });
    expect(completeNumberProvisioning).toHaveBeenCalledWith(domain, expect.objectContaining({ businessId, claimId, providerPhoneId: "PN123", e164: "+14165550199", voiceUrl: "sip-trunk:TK123" }));
  });

  it("buys a number with SMS webhooks and no voice URL, then adds it to the SIP trunk", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const phoneNumberId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("APP_BASE_URL", "https://app.example.test/");
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
    vi.mocked(claimNumberProvisioning).mockResolvedValue({ id: claimId, e164: "+14165550199", selection: { countryCode: "CA", kind: "local" }, carrier: "twilio", countsForPartner: false, reservedAt: new Date(), providerOrderId: null });
    vi.mocked(completeNumberProvisioning).mockResolvedValue(phoneNumberId);
    const findOwnedPhoneNumber = vi.fn().mockResolvedValue(null);
    const purchasePhoneNumber = vi.fn().mockResolvedValue({ providerPhoneId: "PN456", e164: "+14165550199" });
    const addNumberToSipTrunk = vi.fn().mockResolvedValue(undefined);

    await handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony: twilioTelephony({ findOwnedPhoneNumber, purchasePhoneNumber, addNumberToSipTrunk }) });

    expect(purchasePhoneNumber).toHaveBeenCalledWith({
      e164: "+14165550199",
      friendlyName: `LobbyStack ${businessId}`,
      smsUrl: "https://app.example.test/api/webhooks/twilio/sms",
      statusCallbackUrl: "https://app.example.test/api/webhooks/twilio/status",
    });
    expect(addNumberToSipTrunk).toHaveBeenCalledWith({ trunkSid: "TK123", providerPhoneId: "PN456" });
  });

  it("buys UK and Australian numbers under their regulatory bundle", async () => {
    const businessId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
    vi.stubEnv("TWILIO_GB_BUNDLE_SID", "BUGB");
    vi.stubEnv("TWILIO_AU_BUNDLE_SID", "BUAU");
    vi.stubEnv("TWILIO_AU_ADDRESS_SID", "ADAU");
    vi.mocked(completeNumberProvisioning).mockResolvedValue(randomUUID());
    const purchasePhoneNumber = vi.fn().mockResolvedValue({ providerPhoneId: "PN456", e164: "+447700900123" });
    const twilio = { findOwnedPhoneNumber: vi.fn().mockResolvedValue(null), purchasePhoneNumber, addNumberToSipTrunk: vi.fn().mockResolvedValue(undefined) };
    for (const [countryCode, e164] of [["GB", "+447700900123"], ["AU", "+61491570006"]] as const) {
      const claimId = randomUUID();
      vi.mocked(claimNumberProvisioning).mockResolvedValue({ id: claimId, e164, selection: { countryCode, kind: "mobile" }, carrier: "twilio", countsForPartner: false, reservedAt: new Date(), providerOrderId: null });
      await handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony: twilioTelephony(twilio) });
    }
    expect(purchasePhoneNumber).toHaveBeenNthCalledWith(1, expect.objectContaining({ e164: "+447700900123", bundleSid: "BUGB" }));
    expect(purchasePhoneNumber.mock.calls[0]![0]).not.toHaveProperty("addressSid");
    expect(purchasePhoneNumber).toHaveBeenNthCalledWith(2, expect.objectContaining({ e164: "+61491570006", bundleSid: "BUAU", addressSid: "ADAU" }));
  });

  it("fails a UK claim without buying when the UK bundle isn't set", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
    vi.stubEnv("TWILIO_GB_BUNDLE_SID", "");
    vi.mocked(claimNumberProvisioning).mockResolvedValue({ id: claimId, e164: "+447700900123", selection: { countryCode: "GB", kind: "mobile" }, carrier: "twilio", countsForPartner: false, reservedAt: new Date(), providerOrderId: null });
    const purchasePhoneNumber = vi.fn();

    await expect(handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony: twilioTelephony({ findOwnedPhoneNumber: vi.fn().mockResolvedValue(null), purchasePhoneNumber, addNumberToSipTrunk: vi.fn() }) })).rejects.toThrow("TWILIO_GB_BUNDLE_SID is required");
    expect(purchasePhoneNumber).not.toHaveBeenCalled();
    expect(failNumberProvisioning).toHaveBeenCalledWith(domain, expect.objectContaining({ businessId, claimId, unavailable: false }));
  });

  it("releases a purchased number when it can't join the SIP trunk", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("APP_BASE_URL", "https://app.example.test");
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
    vi.mocked(claimNumberProvisioning).mockResolvedValue({ id: claimId, e164: "+14165550199", selection: { countryCode: "CA", kind: "local" }, carrier: "twilio", countsForPartner: false, reservedAt: new Date(), providerOrderId: null });
    const purchasePhoneNumber = vi.fn().mockResolvedValue({ providerPhoneId: "PN789", e164: "+14165550199" });
    const addNumberToSipTrunk = vi.fn().mockRejectedValue(new Error("trunk unavailable"));
    const releasePhoneNumber = vi.fn().mockResolvedValue(undefined);

    await expect(handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony: twilioTelephony({ findOwnedPhoneNumber: vi.fn().mockResolvedValue(null), purchasePhoneNumber, addNumberToSipTrunk, releasePhoneNumber }) })).rejects.toThrow("trunk unavailable");
    expect(releasePhoneNumber).toHaveBeenCalledWith({ providerPhoneId: "PN789" });
    expect(failNumberProvisioning).toHaveBeenCalledWith(domain, expect.objectContaining({ businessId, claimId }));
  });

  it("reads what a partner's number costs before buying it, and records the cost with the number", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const phoneNumberId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("APP_BASE_URL", "https://app.example.test");
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
    vi.mocked(claimNumberProvisioning).mockResolvedValue({ id: claimId, e164: "+14165550199", selection: { countryCode: "CA", kind: "local" }, carrier: "twilio", countsForPartner: true, reservedAt: new Date(), providerOrderId: null });
    vi.mocked(completeNumberProvisioning).mockResolvedValue(phoneNumberId);
    const calls: string[] = [];
    const getPhoneNumberMonthlyPrice = vi.fn(async () => { calls.push("price"); return { monthlyCents: 325 }; });
    const purchasePhoneNumber = vi.fn(async () => { calls.push("purchase"); return { providerPhoneId: "PN321", e164: "+14165550199" }; });

    await expect(handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony: twilioTelephony({ findOwnedPhoneNumber: vi.fn().mockResolvedValue(null), purchasePhoneNumber, addNumberToSipTrunk: vi.fn().mockResolvedValue(undefined), getPhoneNumberMonthlyPrice }) })).resolves.toEqual({ status: "completed", entityId: phoneNumberId });
    expect(getPhoneNumberMonthlyPrice).toHaveBeenCalledWith({ countryCode: "CA", kind: "local" });
    expect(calls).toEqual(["price", "purchase"]);
    expect(completeNumberProvisioning).toHaveBeenCalledWith(domain, expect.objectContaining({ businessId, claimId, providerPhoneId: "PN321", monthlyCostCents: 325 }));
  });

  it("buys no partner number whose cost it can't read, and fails the claim", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("APP_BASE_URL", "https://app.example.test");
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
    vi.mocked(claimNumberProvisioning).mockResolvedValue({ id: claimId, e164: "+14165550199", selection: { countryCode: "CA", kind: "local" }, carrier: "twilio", countsForPartner: true, reservedAt: new Date(), providerOrderId: null });
    const purchasePhoneNumber = vi.fn();
    const getPhoneNumberMonthlyPrice = vi.fn().mockRejectedValue(new Error("pricing unavailable"));

    await expect(handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony: twilioTelephony({ findOwnedPhoneNumber: vi.fn().mockResolvedValue(null), purchasePhoneNumber, addNumberToSipTrunk: vi.fn(), getPhoneNumberMonthlyPrice }) })).rejects.toThrow("pricing unavailable");
    expect(purchasePhoneNumber).not.toHaveBeenCalled();
    expect(completeNumberProvisioning).not.toHaveBeenCalled();
    expect(failNumberProvisioning).toHaveBeenCalledOnce();
  });

  it("retries a claim another attempt still holds once its lease ends", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const domain = { db: undefined as never }; const retryAt = new Date(Date.now() + 60_000);
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
    vi.mocked(claimNumberProvisioning).mockResolvedValue(null);
    vi.mocked(numberProvisioningLeaseEndsAt).mockResolvedValue(retryAt);
    const purchasePhoneNumber = vi.fn();

    await expect(handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony: twilioTelephony({ findOwnedPhoneNumber: vi.fn(), purchasePhoneNumber, addNumberToSipTrunk: vi.fn() }) })).resolves.toEqual({ status: "deferred", entityId: claimId, retryAt });
    expect(purchasePhoneNumber).not.toHaveBeenCalled();
  });

  it("keeps a claim waiting while the carrier finishes the order, then checks that order again", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const phoneNumberId = randomUUID(); const domain = { db: undefined as never }; const retryAt = new Date(Date.now() + 600_000);
    const claim = { id: claimId, e164: "+447700900123", selection: { countryCode: "GB", kind: "local" }, carrier: "telnyx" as const, countsForPartner: false, reservedAt: new Date(), providerOrderId: null };
    vi.mocked(claimNumberProvisioning).mockResolvedValueOnce(claim);
    vi.mocked(deferNumberProvisioning).mockResolvedValue(retryAt);
    const inventory = { findOwnedPhoneNumber: vi.fn().mockResolvedValue(null), purchasePhoneNumber: vi.fn().mockRejectedValueOnce(new NumberOrderPendingError("still pending", "order-1")).mockResolvedValueOnce({ providerPhoneId: "num-1", e164: claim.e164 }), releasePhoneNumber: vi.fn(), getPhoneNumberMonthlyPrice: vi.fn(), isNumberUnavailableError: () => false };
    const routing = { carrier: "telnyx", forwardsRefusedCalls: false, missingSetup: () => undefined, routeNumber: vi.fn().mockResolvedValue({ target: "sip-connection:1" }) };
    const telephony = { forNumber: (carrier: string) => carrier === "telnyx" ? { carrier: "telnyx", inventory, routing } : undefined } as never;
    const job = { jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false } as const;

    await expect(handleJob(job, { domain, telephony })).resolves.toEqual({ status: "deferred", entityId: claimId, retryAt });
    expect(deferNumberProvisioning).toHaveBeenCalledWith(domain, { businessId, claimId, providerOrderId: "order-1" });
    expect(failNumberProvisioning).not.toHaveBeenCalled();

    vi.mocked(claimNumberProvisioning).mockResolvedValueOnce({ ...claim, providerOrderId: "order-1" });
    vi.mocked(completeNumberProvisioning).mockResolvedValue(phoneNumberId);
    inventory.findOwnedPhoneNumber.mockClear();
    await expect(handleJob(job, { domain, telephony })).resolves.toEqual({ status: "completed", entityId: phoneNumberId });
    expect(inventory.purchasePhoneNumber).toHaveBeenLastCalledWith(expect.objectContaining({ e164: claim.e164, pendingOrderId: "order-1" }));
    expect(inventory.findOwnedPhoneNumber).not.toHaveBeenCalled();
  });

  it("gives up on an order still pending after the longest wait and releases a number it left on the account", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const domain = { db: undefined as never };
    vi.mocked(claimNumberProvisioning).mockResolvedValue({ id: claimId, e164: "+447700900123", selection: { countryCode: "GB", kind: "local" }, carrier: "telnyx", countsForPartner: false, reservedAt: new Date(Date.now() - NUMBER_ORDER_MAX_WAIT_MS - 1), providerOrderId: "order-1" });
    const inventory = { findOwnedPhoneNumber: vi.fn().mockResolvedValue({ providerPhoneId: "num-late", e164: "+447700900123" }), purchasePhoneNumber: vi.fn().mockRejectedValue(new NumberOrderPendingError("still pending", "order-1")), releasePhoneNumber: vi.fn().mockResolvedValue(undefined), getPhoneNumberMonthlyPrice: vi.fn(), isNumberUnavailableError: () => false };
    const routing = { carrier: "telnyx", forwardsRefusedCalls: false, missingSetup: () => undefined, routeNumber: vi.fn() };
    const telephony = { forNumber: () => ({ carrier: "telnyx", inventory, routing }) } as never;

    await expect(handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony })).rejects.toThrow(/still pending/);
    expect(deferNumberProvisioning).not.toHaveBeenCalled();
    expect(inventory.releasePhoneNumber).toHaveBeenCalledWith({ providerPhoneId: "num-late" });
    // A number the carrier never activated is on the account and billed, so the search for it counts a pending one.
    expect(inventory.findOwnedPhoneNumber).toHaveBeenCalledWith({ e164: "+447700900123", includePending: true });
    expect(failNumberProvisioning).toHaveBeenCalledWith(domain, expect.objectContaining({ businessId, claimId, unavailable: false }));
  });

  it("keeps waiting past the default limit on a carrier that sets a longer one, and gives up at its own", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const domain = { db: undefined as never }; const retryAt = new Date(Date.now() + 600_000);
    const day = 86_400_000;
    const claim = { id: claimId, e164: "+381211234567", selection: { countryCode: "RS", kind: "local" }, carrier: "zadarma" as const, countsForPartner: false, providerOrderId: "381211234567" };
    const inventory = { orderMaxWaitMs: 30 * day, findOwnedPhoneNumber: vi.fn().mockResolvedValue(null), purchasePhoneNumber: vi.fn().mockRejectedValue(new NumberOrderPendingError("still checking", "381211234567")), releasePhoneNumber: vi.fn().mockResolvedValue(undefined), isNumberUnavailableError: () => false };
    const routing = { carrier: "zadarma", forwardsRefusedCalls: false, missingSetup: () => undefined, routeNumber: vi.fn() };
    const telephony = { forNumber: () => ({ carrier: "zadarma", inventory, routing }) } as never;
    const job = { jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false } as const;
    vi.mocked(deferNumberProvisioning).mockResolvedValue(retryAt);

    // Ten days in is past the default five, and still inside Zadarma's month.
    vi.mocked(claimNumberProvisioning).mockResolvedValueOnce({ ...claim, reservedAt: new Date(Date.now() - 10 * day) });
    await expect(handleJob(job, { domain, telephony })).resolves.toEqual({ status: "deferred", entityId: claimId, retryAt });
    expect(failNumberProvisioning).not.toHaveBeenCalled();

    vi.mocked(claimNumberProvisioning).mockResolvedValueOnce({ ...claim, reservedAt: new Date(Date.now() - 31 * day) });
    await expect(handleJob(job, { domain, telephony })).rejects.toThrow(/still checking/);
    expect(failNumberProvisioning).toHaveBeenCalledWith(domain, expect.objectContaining({ businessId, claimId, unavailable: false }));
  });

  it("refuses to provision a number when no SIP trunk is configured", async () => {
    const businessId = randomUUID(); const claimId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("APP_BASE_URL", "https://app.example.test");
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "");
    vi.mocked(claimNumberProvisioning).mockResolvedValue({ id: claimId, e164: "+14165550199", selection: { countryCode: "CA", kind: "local" }, carrier: "twilio", countsForPartner: false, reservedAt: new Date(), providerOrderId: null });
    const purchasePhoneNumber = vi.fn();

    // Failing the claim is better than buying a number that cannot answer.
    await expect(handleJob({ jobId: randomUUID(), type: "phoneNumber.provision", queue: "critical", businessId, payload: { claimId }, trace: {}, idempotencyKey: `claim:${claimId}`, scheduled: false }, { domain, telephony: twilioTelephony({ findOwnedPhoneNumber: vi.fn(), purchasePhoneNumber, addNumberToSipTrunk: vi.fn() }) })).rejects.toThrow(/TWILIO_SIP_TRUNK_SID/);
    expect(purchasePhoneNumber).not.toHaveBeenCalled();
    expect(failNumberProvisioning).toHaveBeenCalledWith(domain, expect.objectContaining({ businessId, claimId, unavailable: false }));
  });

  it("runs all tenant retention work from the hourly privacy job", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };
    vi.mocked(runPrivacyRetentionSweep).mockResolvedValue({ scrubbedFollowUps: 1, scrubbedMessages: 2, scrubbedOperatorDeliveries: 1, deletedTranscripts: 3, deletedUnansweredQuestions: 2, queuedRecordings: 1 });
    vi.mocked(deleteSentProductEventsBefore).mockResolvedValueOnce(1_000).mockResolvedValueOnce(7);

    const result = await handleJob({
      jobId: randomUUID(),
      type: "privacy.scrubMessage",
      queue: "maintenance",
      businessId,
      payload: {},
      trace: {},
      idempotencyKey: `test:${randomUUID()}`,
      scheduled: true,
      recurring: true,
    }, { domain });

    expect(result).toEqual({ status: "completed", entityId: JSON.stringify({ scrubbedFollowUps: 1, scrubbedMessages: 2, scrubbedOperatorDeliveries: 1, deletedTranscripts: 3, deletedUnansweredQuestions: 2, queuedRecordings: 1 }) });
    expect(runPrivacyRetentionSweep).toHaveBeenCalledWith(domain, { businessId });
    expect(deleteSentProductEventsBefore).toHaveBeenCalledWith(domain, {
      businessId,
      before: expect.any(Date),
      limit: 1_000,
    });
    expect(deleteSentProductEventsBefore).toHaveBeenCalledTimes(2);
  });

  it("deletes recordings only through the retention switch", async () => {
    const businessId = randomUUID(); const callId = randomUUID(); const objectId = randomUUID();
    const domain = { db: undefined as never }; const storage = { deleteObject: vi.fn() } as never;
    vi.mocked(deleteCallRecordingForRetention).mockResolvedValue(false);

    const result = await handleJob({ jobId: randomUUID(), type: "privacy.deleteRecording", queue: "maintenance", businessId, payload: { callId, objectId }, trace: {}, idempotencyKey: `retention:${objectId}`, scheduled: false }, { domain, storage });

    expect(result).toEqual({ status: "skipped", entityId: callId });
    expect(deleteCallRecordingForRetention).toHaveBeenCalledWith(domain, { businessId, callId, objectId }, storage);
  });

  it("deletes the files a deleted business stored, and runs again for the ones it couldn't", async () => {
    const domain = { db: undefined as never };
    const objectKeys = ["business/knowledge/menu.pdf", "business/recording/call.wav", "business/knowledge/hours.pdf"];
    const kept = new Set(objectKeys);
    let unavailable = true;
    const storage = {
      deleteObject: vi.fn(async ({ key }: { key: string }) => {
        if (key.endsWith("call.wav") && unavailable) {
          unavailable = false;
          throw new Error("Storage is unavailable.");
        }
        kept.delete(key);
      }),
      headObject: vi.fn(async ({ key }: { key: string }) => (kept.has(key) ? { length: 1, contentType: "application/pdf" } : null)),
    } as never;
    // The business is gone, so the job names none.
    const job: JobEnvelope = { jobId: randomUUID(), type: "privacy.deleteStoredObjects", queue: "maintenance", businessId: null, payload: { objectKeys }, trace: {}, idempotencyKey: `business:${randomUUID()}:delete-stored-objects:0`, scheduled: false };

    await expect(handleJob(job, { domain, storage })).rejects.toThrow("Storage is unavailable.");
    expect([...kept]).toEqual(["business/recording/call.wav"]);
    expect(await handleJob(job, { domain, storage })).toEqual({ status: "completed", entityId: "3" });
    expect(kept.size).toBe(0);
    expect(await handleJob({ ...job, payload: { objectKeys: [] } }, { domain, storage })).toEqual({ status: "skipped", entityId: "0" });
    expect(await handleJob(job, { domain })).toEqual({ status: "skipped", entityId: "3" });
  });

  it("releases the numbers a deleted business held with the provider, but never the shared sender", async () => {
    vi.stubEnv("TWILIO_ALERT_SMS_FROM", "+14165550000");
    const domain = { db: undefined as never };
    const owned = new Set(["PN1", "PN2", "PN3"]);
    const releasePhoneNumber = vi.fn(async ({ providerPhoneId }: { providerPhoneId: string }) => {
      // Twilio answers 404 for a number the account no longer has, which the provider reports as missing.
      if (!owned.delete(providerPhoneId)) throw new CarrierNumberMissingError("twilio", providerPhoneId);
    });
    // The SIP trunk answers, so the account is this deployment's and a 404 means the number is gone.
    const fetchSipTrunk = vi.fn(async () => undefined);
    const twilio = { releasePhoneNumber, fetchSipTrunk };
    const trunked = { TWILIO_SIP_TRUNK_SID: "TK1" };
    // The business is gone, so the job names none.
    const job = (payload: Record<string, unknown>): JobEnvelope => ({ jobId: randomUUID(), type: "phoneNumber.releaseDeleted", queue: "maintenance", businessId: null, payload, trace: {}, idempotencyKey: `phone-number:${randomUUID()}:release-deleted`, scheduled: false });

    expect(await handleJob(job({ providerPhoneId: "PN1", e164: "+14165550101" }), { domain, telephony: twilioTelephony(twilio) })).toEqual({ status: "completed", entityId: "PN1" });
    // Run again, or after a reclaim got there first, it finds the number released already.
    expect(await handleJob(job({ providerPhoneId: "PN1", e164: "+14165550101" }), { domain, telephony: twilioTelephony(twilio, trunked) })).toEqual({ status: "skipped", entityId: "PN1" });
    expect(await handleJob(job({ providerPhoneId: "PN2", e164: "+14165550000" }), { domain, telephony: twilioTelephony(twilio) })).toEqual({ status: "skipped", entityId: "PN2" });
    expect(owned.has("PN2")).toBe(true);
    // Any other failure, or a worker that can't release numbers, runs the job again.
    releasePhoneNumber.mockRejectedValueOnce(new Error("Twilio is unavailable."));
    await expect(handleJob(job({ providerPhoneId: "PN3", e164: "+14165550103" }), { domain, telephony: twilioTelephony(twilio) })).rejects.toThrow("Twilio is unavailable.");
    await expect(handleJob(job({ providerPhoneId: "PN3", e164: "+14165550103" }), { domain })).rejects.toThrow("twilio phone-number release is not configured.");
    expect(await handleJob(job({ providerPhoneId: "PN3", e164: "+14165550103" }), { domain, telephony: twilioTelephony(twilio) })).toEqual({ status: "completed", entityId: "PN3" });
    expect(await handleJob(job({}), { domain, telephony: twilioTelephony(twilio) })).toEqual({ status: "skipped", entityId: "" });
    expect(owned).toEqual(new Set(["PN2"]));
    expect(fetchSipTrunk).toHaveBeenCalledWith({ trunkSid: "TK1" });
    // Without a trunk to confirm the account, a 404 might be another account's, so the job fails and runs again.
    await expect(handleJob(job({ providerPhoneId: "PN1", e164: "+14165550101" }), { domain, telephony: twilioTelephony(twilio, { TWILIO_SIP_TRUNK_SID: "" }) })).rejects.toMatchObject({ name: "CarrierAccountUnconfirmedError" });
  });

  it("deletes what a deleted business's registration left at the carrier", async () => {
    const domain = { db: undefined as never };
    const discard = vi.fn(async () => undefined);
    const forNumber = vi.fn(() => ({ registrar: { discard } }));
    const telephony = { forNumber } as never;
    const job = (payload: Record<string, unknown>): JobEnvelope => ({ jobId: randomUUID(), type: "numberRegistration.discard", queue: "maintenance", businessId: null, payload, trace: {}, idempotencyKey: `number-registration:${randomUUID()}:discard-deleted`, scheduled: false });

    expect(await handleJob(job({ carrier: "telnyx", registrationId: "RG1", endUserId: null, addressId: "AD1", documentIds: ["DC1", 3, ""] }), { domain, telephony })).toEqual({ status: "completed", entityId: "RG1" });
    expect(forNumber).toHaveBeenCalledWith("telnyx");
    expect(discard).toHaveBeenCalledWith({ registrationId: "RG1", endUserId: undefined, addressId: "AD1", documentIds: ["DC1"] });
    expect(await handleJob(job({ carrier: "telnyx" }), { domain, telephony })).toEqual({ status: "skipped", entityId: "" });
    // A worker without the carrier runs the job again later.
    await expect(handleJob(job({ carrier: "twilio", registrationId: "BU1" }), { domain })).rejects.toThrow("twilio number registration is not configured.");
  });

  it("waits for a deleted business's number to be released before it deletes the registration, and fails after a day", async () => {
    const domain = { db: undefined as never };
    const { RegistrationDiscardError } = await import("@lobbystack/providers/telephony/numberRegistration");
    const discard = vi.fn(async () => { throw new RegistrationDiscardError(1); });
    const telephony = { forNumber: vi.fn(() => ({ registrar: { discard } })) } as never;
    const job: JobEnvelope = { jobId: randomUUID(), type: "numberRegistration.discard", queue: "maintenance", businessId: null, payload: { carrier: "twilio", registrationId: "BU1", documentIds: [] }, trace: {}, idempotencyKey: `number-registration:${randomUUID()}:discard-deleted`, scheduled: false };

    const waiting = await handleJob(job, { domain, telephony }, { queuedAtMs: Date.now() - 60_000 });
    expect(waiting).toMatchObject({ status: "deferred", entityId: "BU1" });
    await expect(handleJob(job, { domain, telephony }, { queuedAtMs: Date.now() - 25 * 60 * 60_000 })).rejects.toMatchObject({ name: "RegistrationDiscardError" });
  });

  it("queues a bounded continuation when expired product events remain", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };
    const enqueueProductEventRetentionContinuation = vi.fn().mockResolvedValue(undefined);
    const queuedAtMs = Date.parse("2026-09-21T12:00:00.000Z");
    vi.mocked(runPrivacyRetentionSweep).mockResolvedValue({ scrubbedFollowUps: 0, scrubbedMessages: 0, scrubbedOperatorDeliveries: 0, deletedTranscripts: 0, deletedUnansweredQuestions: 0, queuedRecordings: 0 });
    vi.mocked(deleteSentProductEventsBefore).mockResolvedValue(1_000);

    await handleJob({
      jobId: randomUUID(),
      type: "privacy.scrubMessage",
      queue: "maintenance",
      businessId,
      payload: {},
      trace: {},
      idempotencyKey: `test:${randomUUID()}`,
      scheduled: true,
      recurring: true,
    }, { domain, enqueueProductEventRetentionContinuation }, {
      queueJobId: "repeat:privacy-retention:1726920000000",
      queuedAtMs,
    });

    expect(deleteSentProductEventsBefore).toHaveBeenCalledTimes(10);
    expect(enqueueProductEventRetentionContinuation).toHaveBeenCalledWith({
      businessId,
      before: new Date("2026-09-14T12:00:00.000Z"),
      chainId: expect.stringMatching(/^[a-f0-9]{32}$/),
      sequence: 1,
      availableAt: expect.any(Date),
    });
  });

  it("runs a retention continuation without repeating the full privacy sweep or start event", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };
    const chainId = "a".repeat(32);
    vi.mocked(deleteSentProductEventsBefore).mockResolvedValue(23);

    const result = await handleJob({
      jobId: randomUUID(),
      type: "privacy.scrubMessage",
      queue: "maintenance",
      businessId,
      payload: {
        productEventRetentionContinuation: true,
        retentionBefore: "2026-09-14T12:00:00.000Z",
        retentionChainId: chainId,
        retentionSequence: 1,
      },
      trace: {},
      idempotencyKey: `product-event-retention:${businessId}:${chainId}:1`,
      scheduled: false,
    }, { domain });

    expect(result).toEqual({ status: "completed", entityId: `${businessId}:23` });
    expect(runPrivacyRetentionSweep).not.toHaveBeenCalled();
    expect(deleteSentProductEventsBefore).toHaveBeenCalledWith(domain, {
      businessId,
      before: new Date("2026-09-14T12:00:00.000Z"),
      limit: 1_000,
    });
    expect(recordProductEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "workflow.started" }));
  });

  it("does not recreate usage work when Polar is not configured", async () => {
    const result = await handleJob(billingJob({ usageEventId: randomUUID() }), {
      domain: { db: undefined as never },
    });

    expect(result.status).toBe("skipped");
  });

  it("skips malformed usage jobs without touching the database", async () => {
    const result = await handleJob(billingJob({}), {
      domain: { db: undefined as never },
      polar: { recordUsage: async () => undefined },
    });

    expect(result.status).toBe("skipped");
  });

  it("reconciles a persisted Polar provider event", async () => {
    const businessId = randomUUID();
    const providerEventId = randomUUID();
    vi.mocked(reconcileBillingProviderEvent).mockResolvedValue(true);

    const result = await handleJob({
      jobId: randomUUID(),
      type: "billing.reconcile",
      queue: "default",
      businessId,
      payload: { providerEventId },
      trace: {},
      idempotencyKey: `test:${randomUUID()}`,
      scheduled: false,
    }, { domain: { db: undefined as never } });

    expect(result).toEqual({ status: "completed", entityId: providerEventId });
    expect(reconcileBillingProviderEvent).toHaveBeenCalledWith({ db: undefined as never }, { businessId, providerEventId });
  });

  it("fails checkout requests instead of leaving them pending when Polar is unavailable", async () => {
    const businessId = randomUUID();
    const requestId = randomUUID();
    const domain = { db: undefined as never };
    vi.mocked(claimBillingCheckoutRequest).mockResolvedValue(true);
    vi.mocked(markBillingCheckoutFailed).mockResolvedValue(true);

    const result = await handleJob({
      jobId: randomUUID(),
      type: "billing.createCheckout",
      queue: "critical",
      businessId,
      payload: { requestId },
      trace: {},
      idempotencyKey: `test:${randomUUID()}`,
      scheduled: false,
    }, { domain });

    expect(result).toEqual({ status: "skipped", entityId: requestId });
    expect(markBillingCheckoutFailed).toHaveBeenCalledWith(domain, { businessId, requestId, error: "Billing checkout provider is not configured." });
    expect(loadBillingCheckoutRequest).not.toHaveBeenCalled();
    expect(markBillingCheckoutCreated).not.toHaveBeenCalled();
  });

  it("retries a checkout request another worker holds once its lease ends", async () => {
    const businessId = randomUUID(); const requestId = randomUUID(); const domain = { db: undefined as never }; const retryAt = new Date(Date.now() + 60_000);
    vi.mocked(claimBillingCheckoutRequest).mockResolvedValue(false);
    vi.mocked(billingCheckoutLeaseEndsAt).mockResolvedValue(retryAt);
    const createCheckout = vi.fn();

    await expect(handleJob({ jobId: randomUUID(), type: "billing.createCheckout", queue: "critical", businessId, payload: { requestId }, trace: {}, idempotencyKey: `test:${randomUUID()}`, scheduled: false }, { domain, polar: { recordUsage: vi.fn(), createCheckout } })).resolves.toEqual({ status: "deferred", entityId: requestId, retryAt });
    expect(billingCheckoutLeaseEndsAt).toHaveBeenCalledWith(domain, { businessId, requestId });
    expect(createCheckout).not.toHaveBeenCalled();
  });

  it("keeps a checkout processing through a Polar outage and retries it after a delay", async () => {
    const businessId = randomUUID(); const requestId = randomUUID(); const domain = { db: undefined as never }; const retryAt = new Date(Date.now() + 5_000);
    vi.stubEnv("POLAR_STARTER_MONTHLY_PRODUCT_ID", "product-starter-monthly");
    vi.mocked(claimBillingCheckoutRequest).mockResolvedValue(true);
    vi.mocked(loadBillingCheckoutRequest).mockResolvedValue({ id: requestId, businessId, target: "starter", billingInterval: "monthly", status: "processing", checkoutId: null, checkoutUrl: null, error: null, customerEmail: "owner@example.com", externalCustomerId: `business:${businessId}`, onboardingStage: "complete" });
    vi.mocked(deferBillingCheckoutRequest).mockResolvedValue({ status: "deferred", retryAt });
    const createCheckout = vi.fn().mockRejectedValue(new PolarRequestError({ status: 503, transient: true }));

    await expect(handleJob({ jobId: randomUUID(), type: "billing.createCheckout", queue: "critical", businessId, payload: { requestId }, trace: {}, idempotencyKey: `test:${randomUUID()}`, scheduled: false }, { domain, polar: { recordUsage: vi.fn(), createCheckout } }))
      .resolves.toEqual({ status: "deferred", entityId: requestId, retryAt });
    expect(deferBillingCheckoutRequest).toHaveBeenCalledWith(domain, { businessId, requestId });
    expect(markBillingCheckoutFailed).not.toHaveBeenCalled();
  });

  it("fails a checkout when Polar's outage outlasts the retry window", async () => {
    const businessId = randomUUID(); const requestId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("POLAR_STARTER_MONTHLY_PRODUCT_ID", "product-starter-monthly");
    vi.mocked(claimBillingCheckoutRequest).mockResolvedValue(true);
    vi.mocked(loadBillingCheckoutRequest).mockResolvedValue({ id: requestId, businessId, target: "starter", billingInterval: "monthly", status: "processing", checkoutId: null, checkoutUrl: null, error: null, customerEmail: "owner@example.com", externalCustomerId: `business:${businessId}`, onboardingStage: "complete" });
    vi.mocked(deferBillingCheckoutRequest).mockResolvedValue({ status: "failed" });
    const createCheckout = vi.fn().mockRejectedValue(new PolarRequestError({ status: 503, transient: true }));

    await expect(handleJob({ jobId: randomUUID(), type: "billing.createCheckout", queue: "critical", businessId, payload: { requestId }, trace: {}, idempotencyKey: `test:${randomUUID()}`, scheduled: false }, { domain, polar: { recordUsage: vi.fn(), createCheckout } }))
      .rejects.toMatchObject({ name: "UnrecoverableError", message: "Checkout failed: provider_unavailable:503" });
    expect(markBillingCheckoutFailed).toHaveBeenCalledWith(domain, { businessId, requestId, error: "provider_unavailable:503" });
  });

  it("fails a checkout Polar refuses without retrying it", async () => {
    const businessId = randomUUID(); const requestId = randomUUID(); const domain = { db: undefined as never };
    vi.stubEnv("POLAR_STARTER_MONTHLY_PRODUCT_ID", "product-starter-monthly");
    vi.mocked(claimBillingCheckoutRequest).mockResolvedValue(true);
    vi.mocked(loadBillingCheckoutRequest).mockResolvedValue({ id: requestId, businessId, target: "starter", billingInterval: "monthly", status: "processing", checkoutId: null, checkoutUrl: null, error: null, customerEmail: "owner@example.com", externalCustomerId: `business:${businessId}`, onboardingStage: "complete" });
    const createCheckout = vi.fn().mockRejectedValue(new PolarRequestError({ status: 422, transient: false }));

    await expect(handleJob({ jobId: randomUUID(), type: "billing.createCheckout", queue: "critical", businessId, payload: { requestId }, trace: {}, idempotencyKey: `test:${randomUUID()}`, scheduled: false }, { domain, polar: { recordUsage: vi.fn(), createCheckout } }))
      .rejects.toMatchObject({ name: "UnrecoverableError", message: "Checkout failed: provider_rejected:422" });
    expect(markBillingCheckoutFailed).toHaveBeenCalledWith(domain, { businessId, requestId, error: "provider_rejected:422" });
    expect(deferBillingCheckoutRequest).not.toHaveBeenCalled();
  });

  it("sends Polar's back arrow to the plan page without marking checkout successful", async () => {
    const businessId = randomUUID();
    const requestId = randomUUID();
    const domain = { db: undefined as never };
    vi.stubEnv("APP_BASE_URL", "https://app.example/");
    vi.stubEnv("POLAR_STARTER_MONTHLY_PRODUCT_ID", "product-starter-monthly");
    vi.mocked(claimBillingCheckoutRequest).mockResolvedValue(true);
    vi.mocked(loadBillingCheckoutRequest).mockResolvedValue({ id: requestId, businessId, target: "starter", billingInterval: "monthly", status: "processing", checkoutId: null, checkoutUrl: null, error: null, customerEmail: "owner@example.com", externalCustomerId: `business:${businessId}`, onboardingStage: "complete" } as Awaited<ReturnType<typeof loadBillingCheckoutRequest>>);
    vi.mocked(markBillingCheckoutCreated).mockResolvedValue(true as never);
    const createCheckout = vi.fn().mockResolvedValue({ checkoutId: "checkout-1", checkoutUrl: "https://polar.example/checkout-1" });

    const result = await handleJob({
      jobId: randomUUID(),
      type: "billing.createCheckout",
      queue: "critical",
      businessId,
      payload: { requestId },
      trace: {},
      idempotencyKey: `test:${randomUUID()}`,
      scheduled: false,
    }, { domain, polar: { recordUsage: vi.fn(), createCheckout } });

    expect(result).toEqual({ status: "completed", entityId: requestId });
    expect(createCheckout).toHaveBeenCalledWith(expect.objectContaining({
      productId: "product-starter-monthly",
      successUrl: `https://app.example/billing/success?requestId=${requestId}`,
      returnUrl: "https://app.example/settings/plan",
    }));
    vi.unstubAllEnvs();
  });

  describe("a partner's tier", () => {
    const partnerId = randomUUID();
    const tierProducts = { POLAR_PARTNER_STARTER_MONTHLY_PRODUCT_ID: "prod_starter_monthly", POLAR_PARTNER_GROWTH_ANNUAL_PRODUCT_ID: "prod_growth_annual" };
    const checkoutJob = (requestId: string): JobEnvelope => ({ jobId: randomUUID(), type: "billing.createPartnerCheckout", queue: "critical", businessId: null, payload: { partnerId, requestId }, trace: {}, idempotencyKey: `test:${randomUUID()}`, scheduled: false });
    const checkoutRequest = (requestId: string) => ({ requestId, partnerId, tier: "growth" as const, billingInterval: "annual" as const, returnOrigin: "https://acme.portal.example.test", customerEmail: "owner@acme.example.test", externalCustomerId: `partner:${partnerId}` });

    /** Polar, as the worker calls it: it records each checkout it's asked for and makes a page. */
    function fakePolar(result: Promise<{ checkoutId: string; checkoutUrl: string }> = Promise.resolve({ checkoutId: "co_1", checkoutUrl: "https://polar.example.test/co_1" })) {
      const checkouts: unknown[] = [];
      return { checkouts, polar: { recordUsage: vi.fn(), createCheckout: async (input: unknown) => { checkouts.push(input); return await result; } } };
    }

    it("makes the tier's Polar checkout for the partner's customer, and sends the owner back to the console they started from", async () => {
      const requestId = randomUUID();
      const domain = { db: undefined as never };
      for (const [name, value] of Object.entries(tierProducts)) vi.stubEnv(name, value);
      vi.mocked(claimPartnerCheckoutRequest).mockResolvedValue(true);
      vi.mocked(loadPartnerCheckoutRequest).mockResolvedValue(checkoutRequest(requestId));
      vi.mocked(markPartnerCheckoutCreated).mockResolvedValue(true);
      const { checkouts, polar } = fakePolar();

      await expect(handleJob(checkoutJob(requestId), { domain, polar })).resolves.toEqual({ status: "completed", entityId: requestId });
      expect(checkouts).toEqual([{
        productId: "prod_growth_annual",
        customerEmail: "owner@acme.example.test",
        externalCustomerId: `partner:${partnerId}`,
        successUrl: `https://acme.portal.example.test/partner/${partnerId}/billing?checkout=${requestId}`,
        returnUrl: `https://acme.portal.example.test/partner/${partnerId}/billing`,
        idempotencyKey: `partner-checkout:${requestId}`,
      }]);
      expect(markPartnerCheckoutCreated).toHaveBeenCalledWith(domain, { partnerId, requestId, checkoutId: "co_1", checkoutUrl: "https://polar.example.test/co_1" });
      expect(markPartnerCheckoutFailed).not.toHaveBeenCalled();
    });

    it("keeps a tier checkout processing through a Polar outage and retries it after a delay", async () => {
      const requestId = randomUUID();
      const domain = { db: undefined as never };
      for (const [name, value] of Object.entries(tierProducts)) vi.stubEnv(name, value);
      vi.mocked(claimPartnerCheckoutRequest).mockResolvedValue(true);
      vi.mocked(loadPartnerCheckoutRequest).mockResolvedValue(checkoutRequest(requestId));
      const retryAt = new Date(Date.now() + 5_000);
      vi.mocked(deferPartnerCheckoutRequest).mockResolvedValue({ status: "deferred", retryAt });
      const { polar } = fakePolar(Promise.reject(new PolarRequestError({ status: 503, transient: true })));

      await expect(handleJob(checkoutJob(requestId), { domain, polar })).resolves.toEqual({ status: "deferred", entityId: requestId, retryAt });
      expect(deferPartnerCheckoutRequest).toHaveBeenCalledWith(domain, { partnerId, requestId });
      expect(markPartnerCheckoutFailed).not.toHaveBeenCalled();
      expect(markPartnerCheckoutCreated).not.toHaveBeenCalled();
    });

    it("fails a tier checkout when Polar's outage outlasts the retry window", async () => {
      const requestId = randomUUID();
      const domain = { db: undefined as never };
      for (const [name, value] of Object.entries(tierProducts)) vi.stubEnv(name, value);
      vi.mocked(claimPartnerCheckoutRequest).mockResolvedValue(true);
      vi.mocked(loadPartnerCheckoutRequest).mockResolvedValue(checkoutRequest(requestId));
      vi.mocked(deferPartnerCheckoutRequest).mockResolvedValue({ status: "failed" });
      const { polar } = fakePolar(Promise.reject(new PolarRequestError({ status: 503, transient: true })));

      await expect(handleJob(checkoutJob(requestId), { domain, polar })).rejects.toMatchObject({ name: "UnrecoverableError", message: "Checkout failed: provider_unavailable:503" });
      expect(markPartnerCheckoutFailed).toHaveBeenCalledWith(domain, { partnerId, requestId, error: "provider_unavailable:503" });
      expect(markPartnerCheckoutCreated).not.toHaveBeenCalled();
    });

    it("fails a tier checkout Polar refuses without retrying it", async () => {
      const requestId = randomUUID();
      const domain = { db: undefined as never };
      for (const [name, value] of Object.entries(tierProducts)) vi.stubEnv(name, value);
      vi.mocked(claimPartnerCheckoutRequest).mockResolvedValue(true);
      vi.mocked(loadPartnerCheckoutRequest).mockResolvedValue(checkoutRequest(requestId));
      const { polar } = fakePolar(Promise.reject(new PolarRequestError({ status: 422, transient: false })));

      await expect(handleJob(checkoutJob(requestId), { domain, polar })).rejects.toMatchObject({ name: "UnrecoverableError", message: "Checkout failed: provider_rejected:422" });
      expect(markPartnerCheckoutFailed).toHaveBeenCalledWith(domain, { partnerId, requestId, error: "provider_rejected:422" });
      expect(deferPartnerCheckoutRequest).not.toHaveBeenCalled();
      expect(markPartnerCheckoutCreated).not.toHaveBeenCalled();
    });

    it("fails the checkout without calling Polar when Polar or the tier's product isn't configured", async () => {
      const domain = { db: undefined as never };
      vi.mocked(claimPartnerCheckoutRequest).mockResolvedValue(true);
      const withoutPolar = randomUUID();
      await expect(handleJob(checkoutJob(withoutPolar), { domain })).resolves.toEqual({ status: "skipped", entityId: withoutPolar });
      expect(markPartnerCheckoutFailed).toHaveBeenCalledWith(domain, { partnerId, requestId: withoutPolar, error: "Billing checkout provider is not configured." });

      const withoutProduct = randomUUID();
      vi.mocked(loadPartnerCheckoutRequest).mockResolvedValue(checkoutRequest(withoutProduct));
      const { checkouts, polar } = fakePolar();
      await expect(handleJob(checkoutJob(withoutProduct), { domain, polar })).resolves.toEqual({ status: "skipped", entityId: withoutProduct });
      expect(checkouts).toEqual([]);
      expect(markPartnerCheckoutFailed).toHaveBeenCalledWith(domain, { partnerId, requestId: withoutProduct, error: "The tier's Polar product is not configured." });
    });

    it("waits for a checkout another worker holds, and skips a job that names no partner", async () => {
      const requestId = randomUUID();
      const domain = { db: undefined as never };
      const retryAt = new Date(Date.now() + 60_000);
      vi.mocked(claimPartnerCheckoutRequest).mockResolvedValue(false);
      vi.mocked(partnerCheckoutLeaseEndsAt).mockResolvedValue(retryAt);
      const { checkouts, polar } = fakePolar();
      await expect(handleJob(checkoutJob(requestId), { domain, polar })).resolves.toEqual({ status: "deferred", entityId: requestId, retryAt });
      expect(partnerCheckoutLeaseEndsAt).toHaveBeenCalledWith(domain, { partnerId, requestId });
      await expect(handleJob({ ...checkoutJob(requestId), payload: { requestId } }, { domain, polar })).resolves.toEqual({ status: "skipped", entityId: requestId });
      expect(checkouts).toEqual([]);
    });

    it("reconciles a stored Polar event for the partner with no business in its context, then keeps a trial number the tier now pays for", async () => {
      const providerEventId = randomUUID();
      const domain = { db: undefined as never };
      vi.mocked(reconcilePartnerTier).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      vi.mocked(keepPartnerTrialNumber).mockClear();
      const job: JobEnvelope = { jobId: randomUUID(), type: "billing.reconcilePartner", queue: "default", businessId: null, payload: { partnerId, providerEventId }, trace: {}, idempotencyKey: `test:${randomUUID()}`, scheduled: false };
      await expect(handleJob(job, { domain })).resolves.toEqual({ status: "completed", entityId: providerEventId });
      expect(keepPartnerTrialNumber).toHaveBeenCalledWith(domain, { partnerId });
      // An event that isn't the partner's changes nothing to keep.
      await expect(handleJob(job, { domain })).resolves.toEqual({ status: "skipped", entityId: providerEventId });
      expect(reconcilePartnerTier).toHaveBeenCalledWith(domain, { partnerId, providerEventId });
      expect(keepPartnerTrialNumber).toHaveBeenCalledTimes(1);
    });
  });

  describe("a partner's own domain", () => {
    const domainJob = (type: "partnerDomain.provision" | "partnerDomain.check" | "partnerDomain.remove", payload: Record<string, unknown>): JobEnvelope => ({ jobId: randomUUID(), type, queue: type === "partnerDomain.provision" ? "default" : "maintenance", businessId: null, payload, trace: {}, idempotencyKey: `test:${randomUUID()}`, scheduled: type === "partnerDomain.check" });
    const customDomainsWith = (kind: "cloudflare" | "caddy" = "cloudflare") => ({ hostnames: new FakeCustomHostnames(kind), lookupTxt: new FakeTxtRecords().lookup });

    it("registers a partner's new domain with the provider this deployment uses, with no business in its context", async () => {
      const domain = { db: undefined as never };
      const customDomains = customDomainsWith("caddy");
      const domainId = randomUUID();
      vi.mocked(provisionPartnerCustomDomain).mockResolvedValueOnce("provisioned").mockResolvedValueOnce("skipped");
      await expect(handleJob(domainJob("partnerDomain.provision", { partnerId: randomUUID(), domainId }), { domain, customDomains })).resolves.toEqual({ status: "completed", entityId: domainId });
      expect(provisionPartnerCustomDomain).toHaveBeenCalledWith(domain, customDomains, { domainId });
      await expect(handleJob(domainJob("partnerDomain.provision", { domainId }), { domain, customDomains })).resolves.toEqual({ status: "skipped", entityId: domainId });
    });

    it("skips every domain job when the deployment issues no certificates for partners' domains, and a job that names no domain", async () => {
      const domain = { db: undefined as never };
      await expect(handleJob(domainJob("partnerDomain.provision", { domainId: randomUUID() }), { domain })).resolves.toMatchObject({ status: "skipped" });
      await expect(handleJob(domainJob("partnerDomain.check", {}), { domain })).resolves.toEqual({ status: "skipped" });
      await expect(handleJob(domainJob("partnerDomain.remove", { hostname: "app.acme.example", provider: "cloudflare", providerHostnameId: "ch_1" }), { domain })).resolves.toMatchObject({ status: "skipped" });
      await expect(handleJob(domainJob("partnerDomain.provision", { domainId: "not-a-uuid" }), { domain, customDomains: customDomainsWith() })).resolves.toMatchObject({ status: "skipped" });
      expect(provisionPartnerCustomDomain).not.toHaveBeenCalled();
      expect(checkPartnerCustomDomains).not.toHaveBeenCalled();
      expect(removePartnerCustomHostname).not.toHaveBeenCalled();
    });

    it("checks the domains still waiting each minute, and fails the job only when nothing answered", async () => {
      const domain = { db: undefined as never };
      const customDomains = customDomainsWith();
      vi.mocked(checkPartnerCustomDomains)
        .mockResolvedValueOnce({ checked: 2, activated: 1, failed: 0, unanswered: 1 })
        .mockResolvedValueOnce({ checked: 0, activated: 0, failed: 0, unanswered: 0 })
        .mockRejectedValueOnce(new Error("couldn't answer for any of 2"));
      await expect(handleJob(domainJob("partnerDomain.check", {}), { domain, customDomains })).resolves.toEqual({ status: "completed", entityId: "2:1:0:1" });
      await expect(handleJob(domainJob("partnerDomain.check", {}), { domain, customDomains })).resolves.toEqual({ status: "skipped", entityId: "0:0:0:0" });
      await expect(handleJob(domainJob("partnerDomain.check", {}), { domain, customDomains })).rejects.toThrow("couldn't answer");
      expect(checkPartnerCustomDomains).toHaveBeenCalledWith(domain, customDomains);
    });

    it("removes a domain from the provider that set it up, and leaves one another provider set up alone", async () => {
      const domain = { db: undefined as never };
      const customDomains = customDomainsWith("cloudflare");
      vi.mocked(removePartnerCustomHostname).mockResolvedValue("removed");
      const payload = { partnerId: randomUUID(), hostname: "app.acme.example", provider: "cloudflare", providerHostnameId: "ch_1" };
      await expect(handleJob(domainJob("partnerDomain.remove", payload), { domain, customDomains })).resolves.toEqual({ status: "completed", entityId: "ch_1" });
      expect(removePartnerCustomHostname).toHaveBeenCalledWith(domain, customDomains.hostnames, { hostname: "app.acme.example", providerHostnameId: "ch_1" });
      await expect(handleJob(domainJob("partnerDomain.remove", { ...payload, provider: "caddy" }), { domain, customDomains })).resolves.toEqual({ status: "skipped", entityId: "ch_1" });
      expect(removePartnerCustomHostname).toHaveBeenCalledTimes(1);
    });
  });

  describe("the extra numbers add-on", () => {
    const envelope = (type: JobEnvelope["type"], businessId: string, payload: Record<string, unknown> = {}): JobEnvelope => ({ jobId: randomUUID(), type, queue: "critical", businessId, payload, trace: {}, idempotencyKey: `test:${randomUUID()}`, scheduled: false });
    afterEach(() => { vi.unstubAllEnvs(); });

    it("opens a Polar checkout for the monthly add-on product that brings the payer back to the agent's phone page", async () => {
      vi.stubEnv("POLAR_EXTRA_NUMBERS_PRODUCT_ID", "prod_extra");
      vi.stubEnv("APP_BASE_URL", "https://app.example.test");
      const businessId = randomUUID(); const requestId = randomUUID(); const agentId = randomUUID(); const domain = { db: undefined as never };
      vi.mocked(claimBillingCheckoutRequest).mockResolvedValue(true);
      vi.mocked(loadExtraNumbersCheckoutRequest).mockResolvedValue({ customerEmail: "sam@example.test", externalCustomerId: `business:${businessId}`, agentId });
      const createCheckout = vi.fn().mockResolvedValue({ checkoutId: "co_1", checkoutUrl: "https://polar.test/co_1" });
      await expect(handleJob(envelope("billing.createExtraNumbersCheckout", businessId, { requestId }), { domain, polar: { recordUsage: vi.fn(), createCheckout } })).resolves.toEqual({ status: "completed", entityId: requestId });
      expect(createCheckout).toHaveBeenCalledWith({ productId: "prod_extra", customerEmail: "sam@example.test", externalCustomerId: `business:${businessId}`, successUrl: `https://app.example.test/agents/${agentId}/channels/phone?extraNumbersCheckout=${requestId}`, returnUrl: `https://app.example.test/agents/${agentId}/channels/phone`, idempotencyKey: `extra-numbers-checkout:${requestId}` });
      expect(markBillingCheckoutCreated).toHaveBeenCalledWith(domain, { businessId, requestId, checkoutId: "co_1", checkoutUrl: "https://polar.test/co_1" });
    });

    it("fails the checkout when the add-on product isn't set", async () => {
      vi.stubEnv("POLAR_EXTRA_NUMBERS_PRODUCT_ID", "");
      const businessId = randomUUID(); const requestId = randomUUID(); const domain = { db: undefined as never };
      vi.mocked(claimBillingCheckoutRequest).mockResolvedValue(true);
      const createCheckout = vi.fn();
      await expect(handleJob(envelope("billing.createExtraNumbersCheckout", businessId, { requestId }), { domain, polar: { recordUsage: vi.fn(), createCheckout } })).resolves.toEqual({ status: "skipped", entityId: requestId });
      expect(markBillingCheckoutFailed).toHaveBeenCalledWith(domain, { businessId, requestId, error: "POLAR_EXTRA_NUMBERS_PRODUCT_ID is not set." });
      expect(createCheckout).not.toHaveBeenCalled();
    });

    it("cancels the add-on at the end of its period when the plan ends, and does nothing when it's already as it should be", async () => {
      const businessId = randomUUID(); const domain = { db: undefined as never };
      const setCancelAtPeriodEnd = vi.fn().mockResolvedValue(undefined);
      vi.mocked(extraNumbersSubscriptionChange).mockResolvedValueOnce({ subscriptionId: "sub_extra", cancelAtPeriodEnd: true }).mockResolvedValueOnce(null);
      await expect(handleJob(envelope("billing.syncExtraNumbersSubscription", businessId), { domain, polar: { recordUsage: vi.fn(), setCancelAtPeriodEnd } })).resolves.toEqual({ status: "completed", entityId: businessId });
      expect(setCancelAtPeriodEnd).toHaveBeenCalledWith({ subscriptionId: "sub_extra", cancelAtPeriodEnd: true });
      await expect(handleJob(envelope("billing.syncExtraNumbersSubscription", businessId), { domain, polar: { recordUsage: vi.fn(), setCancelAtPeriodEnd } })).resolves.toEqual({ status: "skipped", entityId: businessId });
      expect(setCancelAtPeriodEnd).toHaveBeenCalledTimes(1);
    });
  });

  describe("the daily Polar billing sync", () => {
    const job: JobEnvelope = { jobId: randomUUID(), type: "billing.syncPolar", queue: "maintenance", businessId: null, payload: {}, trace: {}, idempotencyKey: "polar-billing-sync", scheduled: true, recurring: true };

    it("is skipped without Polar, and otherwise logs its report", async () => {
      const domain = { db: undefined as never };
      await expect(handleJob(job, { domain })).resolves.toEqual({ status: "skipped" });
      expect(syncPolarBilling).not.toHaveBeenCalled();

      const billingSync = { polar: { listSubscriptions: vi.fn() }, dispatcher: {} as never };
      const change = { subscriptionId: "sub-1", state: "canceled", plan: null, billingInterval: null, periodEnd: null, endsAt: null, modifiedAt: null, cancelAtPeriodEnd: false };
      vi.mocked(syncPolarBilling).mockResolvedValueOnce({
        mode: "report",
        applied: 0,
        report: { summary: { polarSubscriptions: 1, skipped: { support: 0, extraNumbers: 0, partner: 0 }, businessesWithBillingAccount: 1, mismatches: 1, changes: 1 }, rows: [{ businessId: "business-1", app: null, polar: { subscriptionId: "sub-1", product: "pro", status: "canceled", periodEnd: null, endedAt: null }, match: "uuid", reasons: ["ended in Polar but live in app"], change }] },
      });
      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
      await expect(handleJob(job, { domain, billingSync })).resolves.toEqual({ status: "skipped", entityId: "report:1:0" });
      expect(syncPolarBilling).toHaveBeenCalledWith(domain, { ...billingSync, env: process.env });
      const line = info.mock.calls.map(([text]) => JSON.parse(String(text)) as Record<string, unknown>).find((entry) => entry.event === "ops.billing.sync");
      expect(line).toMatchObject({ mode: "report", changes: 1, applied: 0, rows: [{ businessId: "business-1", subscriptionId: "sub-1", reasons: ["ended in Polar but live in app"], change }] });
    });
  });

  describe("a business's extra numbers", () => {
    const job: JobEnvelope = { jobId: randomUUID(), type: "billing.chargeExtraNumbers", queue: "maintenance", businessId: null, payload: {}, trace: {}, idempotencyKey: "extra-number-charges", scheduled: true, recurring: true };

    it("reports each month a business pays for to Polar, under the business's customer, at the number's price in cents", async () => {
      const domain = { db: undefined as never };
      const businessId = randomUUID(); const chargeId = randomUUID();
      const periodStart = new Date("2026-11-03T12:00:00.000Z");
      vi.mocked(settleExtraNumberCharges).mockImplementation(async (_domain, { report }) => {
        await report({ chargeId, businessId, billingKey: `business:${businessId}`, countryCode: "CA", month: 1, periodStart, amountCents: 115, idempotencyKey: `extra-number:${chargeId}:1` });
        return { settled: 2, charged: 1 };
      });
      const recordUsage = vi.fn().mockResolvedValue(undefined);

      await expect(handleJob(job, { domain, polar: { recordUsage } })).resolves.toEqual({ status: "completed", entityId: "2:1" });
      expect(recordUsage).toHaveBeenCalledWith({ eventName: "billing.extra_numbers", externalCustomerId: `business:${businessId}`, quantity: 115, timestamp: expect.not.stringMatching(/^2026-11-03T12:00:00/), idempotencyKey: `extra-number:${chargeId}:1`, businessId, usageKind: "extra_number" });
    });

    it("lets a failed report fail the job, and charges nothing without Polar", async () => {
      const domain = { db: undefined as never };
      vi.mocked(settleExtraNumberCharges).mockImplementation(async (_domain, { report }) => {
        await report({ chargeId: randomUUID(), businessId: randomUUID(), billingKey: "business:x", countryCode: "US", month: 0, periodStart: new Date(), amountCents: 115, idempotencyKey: "extra-number:x:0" });
        return { settled: 1, charged: 1 };
      });
      await expect(handleJob(job, { domain, polar: { recordUsage: vi.fn().mockRejectedValue(new Error("Polar request failed with status 503.")) } })).rejects.toThrow("status 503");
      vi.mocked(settleExtraNumberCharges).mockClear();
      await expect(handleJob(job, { domain })).resolves.toEqual({ status: "skipped" });
      expect(settleExtraNumberCharges).not.toHaveBeenCalled();
    });
  });

  describe("a partner's numbers", () => {
    const job: JobEnvelope = { jobId: randomUUID(), type: "billing.chargePartnerNumbers", queue: "maintenance", businessId: null, payload: {}, trace: {}, idempotencyKey: "partner-number-charges", scheduled: true, recurring: true };
    /** Every partner tier product, so the deployment bills tiers. */
    const billTiers = () => {
      for (const tier of ["STARTER", "GROWTH", "SCALE"]) for (const interval of ["MONTHLY", "ANNUAL"]) vi.stubEnv(`POLAR_PARTNER_${tier}_${interval}_PRODUCT_ID`, `prod_${tier}_${interval}`);
    };

    it("reports each month a partner pays for to Polar, under the partner's customer, as what the host pays in cents", async () => {
      billTiers();
      const domain = { db: undefined as never };
      const partnerId = randomUUID(); const businessId = randomUUID(); const chargeId = randomUUID();
      const periodStart = new Date("2026-11-03T12:00:00.000Z");
      vi.mocked(settlePartnerNumberCharges).mockImplementation(async (_domain, { report }) => {
        await report({ chargeId, partnerId, businessId, month: 2, periodStart, amountCents: 325, idempotencyKey: `partner-number:${chargeId}:2` });
        return { settled: 3, charged: 1 };
      });
      const recordUsage = vi.fn().mockResolvedValue(undefined);

      await expect(handleJob(job, { domain, polar: { recordUsage } })).resolves.toEqual({ status: "completed", entityId: "3:1" });
      expect(settlePartnerNumberCharges).toHaveBeenCalledWith(domain, expect.objectContaining({ tierBilling: true, report: expect.any(Function) }));
      expect(recordUsage).toHaveBeenCalledWith({ eventName: "billing.partner_extra_numbers", externalCustomerId: `partner:${partnerId}`, quantity: 325, timestamp: "2026-11-03T12:00:00.000Z", idempotencyKey: `partner-number:${chargeId}:2`, businessId, usageKind: "partner_extra_number" });
    });

    it("lets a failed report fail the job, and charges nothing without Polar", async () => {
      billTiers();
      const domain = { db: undefined as never };
      vi.mocked(settlePartnerNumberCharges).mockImplementation(async (_domain, { report }) => {
        await report({ chargeId: randomUUID(), partnerId: randomUUID(), businessId: randomUUID(), month: 0, periodStart: new Date(), amountCents: 325, idempotencyKey: "partner-number:x:0" });
        return { settled: 1, charged: 1 };
      });
      await expect(handleJob(job, { domain, polar: { recordUsage: vi.fn().mockRejectedValue(new Error("Polar request failed with status 503.")) } })).rejects.toThrow("status 503");
      vi.mocked(settlePartnerNumberCharges).mockClear();
      await expect(handleJob(job, { domain })).resolves.toEqual({ status: "skipped" });
      expect(settlePartnerNumberCharges).not.toHaveBeenCalled();
    });

    it("settles months without Polar on a deployment that bills no tiers, which charges none of them", async () => {
      const domain = { db: undefined as never };
      vi.mocked(settlePartnerNumberCharges).mockResolvedValue({ settled: 2, charged: 0 });
      await expect(handleJob(job, { domain })).resolves.toEqual({ status: "completed", entityId: "2:0" });
      expect(settlePartnerNumberCharges).toHaveBeenCalledWith(domain, expect.objectContaining({ tierBilling: false }));
    });
  });

  describe("a partner's lifecycle", () => {
    const job: JobEnvelope = { jobId: randomUUID(), type: "partnerLifecycle.advance", queue: "maintenance", businessId: null, payload: {}, trace: {}, idempotencyKey: "partner-lifecycle", scheduled: true, recurring: true };

    it("sends every partner the clock with no business in its context, and says how many moved and how many businesses it deleted", async () => {
      const domain = { db: undefined as never };
      vi.mocked(advancePartnerLifecycles)
        .mockResolvedValueOnce({ moved: 2, deleted: 0, waiting: 0 })
        .mockResolvedValueOnce({ moved: 0, deleted: 3, waiting: 1 })
        .mockResolvedValueOnce({ moved: 0, deleted: 0, waiting: 1 });
      await expect(handleJob(job, { domain })).resolves.toEqual({ status: "completed", entityId: "2:0" });
      await expect(handleJob(job, { domain })).resolves.toEqual({ status: "completed", entityId: "0:3" });
      // A business whose number is still being bought waits for the next run.
      await expect(handleJob(job, { domain })).resolves.toEqual({ status: "skipped", entityId: "0:0" });
      expect(advancePartnerLifecycles).toHaveBeenCalledWith(domain);
    });

    it("fails the run when a partner couldn't move or a business couldn't be deleted, so the queue shows it", async () => {
      vi.mocked(advancePartnerLifecycles).mockRejectedValueOnce(new PartnerLifecycleError([{ partnerId: randomUUID(), error: new Error("connection reset") }]));
      await expect(handleJob(job, { domain: { db: undefined as never } })).rejects.toThrow("Couldn't move 1 partner through the lifecycle");
      vi.mocked(advancePartnerLifecycles).mockRejectedValueOnce(new PartnerLifecycleError([{ partnerId: randomUUID(), businessId: randomUUID(), error: new Error("connection reset") }, { partnerId: randomUUID(), businessId: randomUUID(), error: new Error("connection reset") }]));
      await expect(handleJob(job, { domain: { db: undefined as never } })).rejects.toThrow("Couldn't delete 2 businesses of partners that reached deletion");
    });
  });

  it("runs the global affiliate payout job without a business context", async () => {
    const payoutRunId = randomUUID();
    const domain = { db: undefined as never };
    vi.mocked(generateAffiliatePayoutRun).mockResolvedValue({ payoutRunId, periodKey: "2026-07", status: "draft", assignedCommissions: 0, totalCents: 0 });

    const result = await handleJob({
      jobId: randomUUID(),
      type: "affiliate.generatePayoutRun",
      queue: "maintenance",
      businessId: null,
      payload: { periodKey: "2026-07", createdAt: "2026-08-01T00:00:00.000Z" },
      trace: {},
      idempotencyKey: `test:${randomUUID()}`,
      scheduled: true,
    }, { domain });

    expect(result).toEqual({ status: "completed", entityId: payoutRunId });
    expect(generateAffiliatePayoutRun).toHaveBeenCalledWith(domain, { periodKey: "2026-07", createdAt: "2026-08-01T00:00:00.000Z" });
  });

  it("expires due prospect demos without a business context", async () => {
    const domain = { db: undefined as never };
    vi.mocked(expireProspectDemos).mockResolvedValue(2);

    const result = await handleJob({
      jobId: randomUUID(),
      type: "prospectDemo.expire",
      queue: "maintenance",
      businessId: null,
      payload: {},
      trace: {},
      idempotencyKey: "prospect-demo-expiry",
      scheduled: true,
    }, { domain });

    expect(result).toEqual({ status: "completed", entityId: "2" });
    expect(expireProspectDemos).toHaveBeenCalledWith(domain);
  });

  it("hands each delivery job to the outbound delivery module", async () => {
    const businessId = randomUUID(); const domain = { db: undefined as never }; const dependencies = { domain, telephony: twilioTelephony({}) };
    const job = (type: JobEnvelope["type"], payload: Record<string, unknown>): JobEnvelope => ({ jobId: randomUUID(), type, queue: "critical", businessId, payload, trace: {}, idempotencyKey: `test:${randomUUID()}`, scheduled: false });
    const retryAt = new Date(Date.now() + 60_000);
    vi.mocked(deliverOutbound).mockResolvedValue({ status: "deferred", entityId: "row", retryAt });
    const cases: Array<[JobEnvelope, Parameters<typeof deliverOutbound>[2]]> = [
      [job("sms.send", { messageId: "message-1" }), { kind: "message", businessId, messageId: "message-1" }],
      [job("appointment.sendChangeOtp", { verificationId: "verification-1", code: "123456", to: "+15555550123", from: "+15555550124" }), { kind: "changeCode", businessId, verificationId: "verification-1", code: "123456", to: "+15555550123", from: "+15555550124" }],
      [job("phoneVerification.sendCode", { attemptId: "attempt-1", locale: "fr" }), { kind: "verificationCode", businessId, attemptId: "attempt-1", locale: "fr" }],
      [job("notification.dispatch", { notificationId: "notification-1" }), { kind: "notification", businessId, notificationId: "notification-1" }],
      [job("notification.dispatch", { operatorDeliveryId: "delivery-1" }), { kind: "operatorNotification", businessId, deliveryId: "delivery-1" }],
    ];
    for (const [envelope, delivery] of cases) {
      await expect(handleJob(envelope, dependencies, { isFinalAttempt: false })).resolves.toEqual({ status: "deferred", entityId: "row", retryAt });
      expect(deliverOutbound).toHaveBeenLastCalledWith(domain, dependencies, delivery, { isFinalAttempt: false });
    }
  });

  it("never sends a managed enterprise plan's usage to Polar", async () => {
    const job = billingJob({ usageEventId: randomUUID() });
    vi.mocked(loadBillingUsageEvent).mockResolvedValue({ id: String(job.payload.usageEventId), sourceKey: "voice:call-1", isFinal: true, plan: "enterprise", businessId: job.businessId!, usageKind: "voice_seconds", quantity: 120, billableQuantity: null, billingIntervalAtRecordTime: null, createdAt: new Date("2026-01-01T00:00:00.000Z"), syncStatus: "pending", billingKey: "business-key", customerId: "polar-customer-id" });
    const recordUsage = vi.fn();

    expect(await handleJob(job, { domain: { db: undefined as never }, polar: { recordUsage } })).toEqual({ status: "skipped", entityId: String(job.payload.usageEventId) });
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("syncs the existing usage event with a stable Polar idempotency key", async () => {
    const job = billingJob({ usageEventId: randomUUID() });
    const domain = { db: undefined as never };
    vi.mocked(loadBillingUsageEvent).mockResolvedValue({
      id: String(job.payload.usageEventId),
      sourceKey: "alert_sms:operator_notification:delivery-1",
      isFinal: true,
      plan: "starter",
      businessId: job.businessId!,
      usageKind: "alert_sms_segments",
      quantity: 2,
      billableQuantity: null,
      billingIntervalAtRecordTime: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      syncStatus: "pending",
      billingKey: "business-key",
      customerId: "polar-customer-id",
    });
    vi.mocked(markBillingUsageSynced).mockResolvedValue(true);
    const recordUsage = vi.fn().mockResolvedValue(undefined);

    const result = await handleJob(job, { domain, polar: { recordUsage } });

    expect(result).toEqual({ status: "completed", entityId: String(job.payload.usageEventId) });
    expect(recordUsage).toHaveBeenCalledWith({
      eventName: "billing.alert_sms_segments",
      externalCustomerId: "business-key",
      quantity: 2,
      timestamp: "2026-01-01T00:00:00.000Z",
      idempotencyKey: "alert_sms:operator_notification:delivery-1",
      businessId: job.businessId,
      usageKind: "alert_sms_segments",
    });
    expect(markBillingUsageSynced).toHaveBeenCalledWith(domain, { businessId: job.businessId, usageEventId: String(job.payload.usageEventId) });

    const event = vi.mocked(loadBillingUsageEvent).mock.results[0]!.value;
    const original = await event;
    vi.mocked(loadBillingUsageEvent).mockResolvedValue({ ...original!, usageKind: "voice_seconds", quantity: 180, billableQuantity: 30, billingIntervalAtRecordTime: "annual" });
    await handleJob(job, { domain, polar: { recordUsage } });
    expect(recordUsage).toHaveBeenLastCalledWith(expect.objectContaining({ eventName: "billing.voice_minutes", quantity: 0.5, externalCustomerId: "business-key" }));

    for (const change of [{ isFinal: false }, { customerId: null }, { syncStatus: "skipped" }, { plan: "free_cloud" }]) {
      recordUsage.mockClear();
      vi.mocked(loadBillingUsageEvent).mockResolvedValue({ ...original!, ...change });
      expect((await handleJob(job, { domain, polar: { recordUsage } })).status).toBe("skipped");
      expect(recordUsage).not.toHaveBeenCalled();
    }
  });

  it("reports only what a partner's business put past the pool, priced at the tier's rate, to the partner's Polar customer", async () => {
    const job = billingJob({ usageEventId: randomUUID() });
    const domain = { db: undefined as never };
    const partnerId = randomUUID();
    const pooled = {
      id: String(job.payload.usageEventId),
      businessId: job.businessId!,
      usageKind: "voice_seconds",
      isFinal: true,
      syncStatus: "pending",
      createdAt: new Date("2026-10-20T15:00:00.000Z"),
      partnerId,
      overageQuantity: 600,
      overageCents: 200,
      customerId: "polar-partner-customer",
    };
    vi.mocked(loadPoolUsageEvent).mockResolvedValue(pooled);
    vi.mocked(markBillingUsageSynced).mockResolvedValue(true);
    const recordUsage = vi.fn().mockResolvedValue(undefined);

    expect(await handleJob(job, { domain, polar: { recordUsage } })).toEqual({ status: "completed", entityId: pooled.id });
    expect(recordUsage).toHaveBeenCalledWith({
      eventName: "billing.partner_pool_voice_overage",
      externalCustomerId: `partner:${partnerId}`,
      quantity: 200,
      timestamp: "2026-10-20T15:00:00.000Z",
      idempotencyKey: `partner-pool:${pooled.id}`,
      businessId: job.businessId,
      usageKind: "voice_seconds",
    });
    expect(markBillingUsageSynced).toHaveBeenCalledWith(domain, { businessId: job.businessId, usageEventId: pooled.id });
    // The business's own sync never runs: it pays the host nothing.
    expect(loadBillingUsageEvent).not.toHaveBeenCalled();

    vi.mocked(loadPoolUsageEvent).mockResolvedValue({ ...pooled, usageKind: "chat_ai_tokens", overageQuantity: 1, overageCents: 1.5 });
    await handleJob(job, { domain, polar: { recordUsage } });
    expect(recordUsage).toHaveBeenLastCalledWith(expect.objectContaining({ eventName: "billing.partner_pool_chat_overage", quantity: 1.5, externalCustomerId: `partner:${partnerId}` }));

    // Usage within the pool, a call still open, a partner Polar never billed, or an event already reported sends nothing.
    for (const change of [{ overageCents: 0, overageQuantity: 0, syncStatus: "skipped" }, { isFinal: false }, { customerId: null }, { syncStatus: "synced" }]) {
      recordUsage.mockClear();
      vi.mocked(loadPoolUsageEvent).mockResolvedValue({ ...pooled, ...change });
      expect((await handleJob(job, { domain, polar: { recordUsage } })).status).toBe(change.syncStatus === "synced" ? "completed" : "skipped");
      expect(recordUsage).not.toHaveBeenCalled();
    }

    // When Polar refuses it, the job fails for a retry, records the failure, and leaves the event pending.
    vi.mocked(loadPoolUsageEvent).mockResolvedValue(pooled);
    vi.mocked(markBillingUsageSynced).mockClear();
    const error = new Error("polar unavailable");
    await expect(handleJob(job, { domain, polar: { recordUsage: vi.fn().mockRejectedValue(error) } })).rejects.toThrow(error);
    expect(recordProductEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "ops.billing.usage_sync_failed", businessId: job.businessId, properties: { provider: "polar" } }));
    expect(markBillingUsageSynced).not.toHaveBeenCalled();
  });

  describe("a text Twilio hasn't priced yet", () => {
    // What TwilioProvider.getMessagePricing returns before Twilio sets the price.
    const unpriced = { providerUpdatedAt: "2026-12-01T19:05:00.000Z", providerNumSegments: 1 };
    const priced = { ...unpriced, providerPrice: -0.0083, providerPriceUnit: "usd", providerCostUsd: 0.0083 };
    const minutes = (count: number) => count * 60_000;
    const run = async (providerStatus: string, pricing: Record<string, unknown>, ageMs: number) => {
      const job = pricingJob("sms.syncPrice", { providerMessageId: "SM123", providerStatus });
      const result = await handleJob(job, { domain: { db: undefined as never }, telephony: twilioTelephony({ getMessagePricing: vi.fn().mockResolvedValue(pricing) }) }, { queuedAtMs: Date.now() - ageMs });
      return { job, result };
    };

    it("checks again later without spending an attempt, less often after the first hour", async () => {
      const early = (await run("delivered", unpriced, 0)).result;
      expect(early).toEqual({ status: "deferred", entityId: "SM123", retryAt: expect.any(Date) });
      expect((early as { retryAt: Date }).retryAt.getTime() - Date.now()).toBeLessThanOrEqual(minutes(2));
      const late = (await run("delivered", unpriced, minutes(90))).result;
      expect(late).toEqual({ status: "deferred", entityId: "SM123", retryAt: expect.any(Date) });
      expect((late as { retryAt: Date }).retryAt.getTime() - Date.now()).toBeGreaterThan(minutes(10));
      expect(recordSmsProviderPricing).not.toHaveBeenCalled();
    });

    it("records the price once Twilio sets it", async () => {
      vi.mocked(recordSmsProviderPricing).mockResolvedValue(true);
      const { job, result } = await run("delivered", priced, minutes(5));
      expect(result).toEqual({ status: "completed", entityId: "SM123" });
      expect(recordSmsProviderPricing).toHaveBeenCalledWith({ db: undefined as never }, { businessId: job.businessId, providerMessageId: "SM123", ...priced });
    });

    it("records no cost for a failed or canceled text that's still unpriced at the end of the wait", async () => {
      vi.mocked(recordSmsProviderPricing).mockResolvedValue(true);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      for (const status of ["failed", "canceled"]) {
        vi.mocked(recordSmsProviderPricing).mockClear();
        const { job, result } = await run(status, unpriced, minutes(7 * 60));
        expect(result).toEqual({ status: "completed", entityId: "SM123" });
        expect(recordSmsProviderPricing).toHaveBeenCalledWith({ db: undefined as never }, { businessId: job.businessId, providerMessageId: "SM123", providerUpdatedAt: unpriced.providerUpdatedAt, providerCostUsd: 0 });
      }
      expect(warn).not.toHaveBeenCalled();
    });

    it("warns and skips, without failing, when a text that went out is still unpriced at the end of the wait", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(run("delivered", unpriced, minutes(7 * 60))).resolves.toMatchObject({ result: { status: "skipped", entityId: "SM123" } });
      expect(recordSmsProviderPricing).not.toHaveBeenCalled();
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({ event: "sms.price_missing", carrier: "twilio", providerMessageId: "SM123", providerStatus: "delivered", reason: "never_priced" });
    });

    it("warns and skips at once when the price isn't in US dollars", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(run("delivered", { ...unpriced, providerPrice: -0.0075, providerPriceUnit: "eur" }, 0)).resolves.toMatchObject({ result: { status: "skipped", entityId: "SM123" } });
      expect(recordSmsProviderPricing).not.toHaveBeenCalled();
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({ event: "sms.price_missing", reason: "not_usd", priceUnit: "eur" });
    });
  });

  it("checks a Telnyx text's price again later while Telnyx has no detail record for it", async () => {
    const getMessagePricing = vi.fn().mockResolvedValue({});
    const telephony = { forNumber: (carrier: string) => carrier === "telnyx" ? { carrier: "telnyx", sms: { carrier: "telnyx", getMessagePricing } } : undefined } as never;
    const job = pricingJob("sms.syncPrice", { providerMessageId: "msg_1", providerStatus: "delivered", carrier: "telnyx" });
    await expect(handleJob(job, { domain: { db: undefined as never }, telephony }, { queuedAtMs: Date.now() })).resolves.toEqual({ status: "deferred", entityId: "msg_1", retryAt: expect.any(Date) });
    expect(getMessagePricing).toHaveBeenCalledWith({ providerMessageId: "msg_1" });
  });

  it("records complete Twilio SMS pricing only for terminal messages", async () => {
    const job = pricingJob("sms.syncPrice", { providerMessageId: "SM123", providerStatus: "delivered" });
    vi.mocked(recordSmsProviderPricing).mockResolvedValue(true);
    const getMessagePricing = vi.fn().mockResolvedValue({ providerPrice: -0.0045, providerPriceUnit: "usd", providerCostUsd: 0.0045, providerNumSegments: 1 });

    const result = await handleJob(job, { domain: { db: undefined as never }, telephony: twilioTelephony({ getMessagePricing }) });

    expect(result).toEqual({ status: "completed", entityId: "SM123" });
    expect(getMessagePricing).toHaveBeenCalledWith({ providerMessageId: "SM123" });
    expect(recordSmsProviderPricing).toHaveBeenCalledWith({ db: undefined as never }, { businessId: job.businessId, providerMessageId: "SM123", providerPrice: -0.0045, providerPriceUnit: "usd", providerCostUsd: 0.0045, providerNumSegments: 1 });
  });

  it("does not fetch SMS pricing before the provider reaches a terminal status", async () => {
    const getMessagePricing = vi.fn();
    const job = pricingJob("sms.syncPrice", { providerMessageId: "SM123", providerStatus: "queued" });

    const result = await handleJob(job, { domain: { db: undefined as never }, telephony: twilioTelephony({ getMessagePricing }) });

    expect(result).toEqual({ status: "skipped", entityId: "SM123" });
    expect(getMessagePricing).not.toHaveBeenCalled();
  });

  it("records complete Twilio call pricing for terminal calls", async () => {
    const job = pricingJob("call.syncPrice", { providerCallId: "CA123", providerCallStatus: "completed" });
    vi.mocked(recordCallProviderPricing).mockResolvedValue(true);
    const getCallPricing = vi.fn().mockResolvedValue({ providerPrice: "ignored", providerPriceUnit: "usd", providerCostUsd: 0.12 });

    const result = await handleJob(job, { domain: { db: undefined as never }, telephony: twilioTelephony({ getCallTreePricing: getCallPricing }) });

    expect(result).toEqual({ status: "completed", entityId: "CA123" });
    expect(getCallPricing).toHaveBeenCalledWith({ providerCallId: "CA123" });
    expect(recordCallProviderPricing).toHaveBeenCalledWith({ db: undefined as never }, { businessId: job.businessId, providerCallId: "CA123", providerPrice: "ignored", providerPriceUnit: "usd", providerCostUsd: 0.12 });
  });

  it("prices a GPT-Live phone call by finding its Twilio call on the trunk", async () => {
    const job = pricingJob("call.syncPrice", { callId: "call_1", providerCallStatus: "completed" });
    const startedAt = new Date("2026-09-26T12:00:00Z");
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
    vi.mocked(loadLiveCallForPricing).mockResolvedValue({ startedAt, callerPhone: "+14165550134", carrier: "twilio", dialled: [] });
    vi.mocked(recordCallProviderPricing).mockResolvedValue(true);
    const findTrunkCall = vi.fn().mockResolvedValue("CA777");
    const getCallPricing = vi.fn().mockResolvedValue({ providerPriceUnit: "usd", providerCostUsd: 0.02 });

    const result = await handleJob(job, { domain: { db: undefined as never }, telephony: twilioTelephony({ getCallPricing, findTrunkCall }) });

    expect(result).toEqual({ status: "completed", entityId: "call_1" });
    expect(findTrunkCall).toHaveBeenCalledWith({ trunkSid: "TK123", from: "+14165550134", near: startedAt });
    vi.unstubAllEnvs();
    expect(recordCallProviderPricing).toHaveBeenCalledWith({ db: undefined as never }, expect.objectContaining({ providerCallId: "CA777", callId: "call_1", providerCostUsd: 0.02 }));
  });

  describe("a call the carrier hasn't priced yet", () => {
    const minutes = (count: number) => count * 60_000;
    const domain = { db: undefined as never };
    const warnings = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls.map((call) => JSON.parse(String(call[0])));
    // What TwilioProvider.getCallTreePricing returns while a connected leg is unpriced: the parent's unit, no price.
    const unpricedTree = { providerUpdatedAt: "2026-12-01T19:05:00.000Z", providerPriceUnit: "usd" };
    const mediaStreamsJob = () => pricingJob("call.syncPrice", { providerCallId: "CA123", providerCallStatus: "completed" });
    const liveJob = () => pricingJob("call.syncPrice", { callId: "call_1", providerCallStatus: "completed" });
    const telnyxTelephony = (findLiveCallCost: ReturnType<typeof vi.fn>) => ({ forNumber: (carrier: string) => carrier === "telnyx" ? { carrier: "telnyx", callCost: { carrier: "telnyx", findLiveCallCost } } : undefined }) as never;

    it("keeps checking a Media Streams call with an unpriced leg, less often after the first hour, without spending an attempt", async () => {
      const dependencies = { domain, telephony: twilioTelephony({ getCallTreePricing: vi.fn().mockResolvedValue(unpricedTree) }) };
      const early = await handleJob(mediaStreamsJob(), dependencies, { queuedAtMs: Date.now() });
      expect(early).toEqual({ status: "deferred", entityId: "CA123", retryAt: expect.any(Date) });
      expect((early as { retryAt: Date }).retryAt.getTime() - Date.now()).toBeLessThanOrEqual(minutes(2));
      const late = await handleJob(mediaStreamsJob(), dependencies, { queuedAtMs: Date.now() - minutes(90) });
      expect(late).toEqual({ status: "deferred", entityId: "CA123", retryAt: expect.any(Date) });
      expect((late as { retryAt: Date }).retryAt.getTime() - Date.now()).toBeGreaterThan(minutes(10));
      expect(recordCallProviderPricing).not.toHaveBeenCalled();
    });

    it("warns and skips, without failing, when a Media Streams call is still unpriced at the end of the wait", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const dependencies = { domain, telephony: twilioTelephony({ getCallTreePricing: vi.fn().mockResolvedValue(unpricedTree) }) };
      await expect(handleJob(mediaStreamsJob(), dependencies, { queuedAtMs: Date.now() - minutes(7 * 60) })).resolves.toEqual({ status: "skipped", entityId: "CA123" });
      expect(recordCallProviderPricing).not.toHaveBeenCalled();
      expect(warnings(warn)).toEqual([{ event: "call.price_missing", carrier: "twilio", providerCallId: "CA123", reason: "never_priced", priceUnit: "usd" }]);
    });

    it("warns and skips at once when a call's price isn't in US dollars", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const dependencies = { domain, telephony: twilioTelephony({ getCallTreePricing: vi.fn().mockResolvedValue({ ...unpricedTree, providerPrice: -0.02, providerPriceUnit: "eur" }) }) };
      await expect(handleJob(mediaStreamsJob(), dependencies, { queuedAtMs: Date.now() })).resolves.toEqual({ status: "skipped", entityId: "CA123" });
      expect(recordCallProviderPricing).not.toHaveBeenCalled();
      expect(warnings(warn)).toEqual([{ event: "call.price_missing", carrier: "twilio", providerCallId: "CA123", reason: "not_usd", priceUnit: "eur" }]);
    });

    it("keeps checking a GPT-Live call while its trunk call is missing or unpriced, then warns and skips", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK123");
      vi.mocked(loadLiveCallForPricing).mockResolvedValue({ startedAt: new Date(), callerPhone: "+14165550134", carrier: "twilio", dialled: [] });
      const findTrunkCall = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue("CA777");
      const dependencies = { domain, telephony: twilioTelephony({ getCallPricing: vi.fn().mockResolvedValue({}), findTrunkCall }) };
      await expect(handleJob(liveJob(), dependencies, { queuedAtMs: Date.now() })).resolves.toEqual({ status: "deferred", entityId: "call_1", retryAt: expect.any(Date) });
      await expect(handleJob(liveJob(), dependencies, { queuedAtMs: Date.now() - minutes(90) })).resolves.toEqual({ status: "deferred", entityId: "call_1", retryAt: expect.any(Date) });
      await expect(handleJob(liveJob(), dependencies, { queuedAtMs: Date.now() - minutes(7 * 60) })).resolves.toEqual({ status: "skipped", entityId: "call_1" });
      expect(recordCallProviderPricing).not.toHaveBeenCalled();
      expect(warnings(warn)).toEqual([{ event: "call.price_missing", carrier: "twilio", callId: "call_1", providerCallId: "CA777", reason: "never_priced" }]);
    });

    it("prices a GPT-Live Telnyx call once Telnyx writes its detail record", async () => {
      vi.mocked(loadLiveCallForPricing).mockResolvedValue({ startedAt: new Date(), callerPhone: "+14165550134", carrier: "telnyx", dialled: [] });
      vi.mocked(recordCallProviderPricing).mockResolvedValue(true);
      const priced = { providerCallId: "rec_1", providerPrice: 0.011, providerPriceUnit: "usd", providerCostUsd: 0.011 };
      const findLiveCallCost = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(priced);
      const job = liveJob();
      await expect(handleJob(job, { domain, telephony: telnyxTelephony(findLiveCallCost) }, { queuedAtMs: Date.now() })).resolves.toEqual({ status: "deferred", entityId: "call_1", retryAt: expect.any(Date) });
      await expect(handleJob(job, { domain, telephony: telnyxTelephony(findLiveCallCost) }, { queuedAtMs: Date.now() })).resolves.toEqual({ status: "completed", entityId: "call_1" });
      expect(recordCallProviderPricing).toHaveBeenCalledWith(domain, { businessId: job.businessId, callId: "call_1", ...priced });
    });

    it("warns and skips a GPT-Live Telnyx call billed in another currency", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.mocked(loadLiveCallForPricing).mockResolvedValue({ startedAt: new Date(), callerPhone: "+14165550134", carrier: "telnyx", dialled: [] });
      const findLiveCallCost = vi.fn().mockResolvedValue({ providerCallId: "rec_1", providerPrice: 0.01, providerPriceUnit: "eur" });
      await expect(handleJob(liveJob(), { domain, telephony: telnyxTelephony(findLiveCallCost) }, { queuedAtMs: Date.now() })).resolves.toEqual({ status: "skipped", entityId: "call_1" });
      expect(recordCallProviderPricing).not.toHaveBeenCalled();
      expect(warnings(warn)).toEqual([{ event: "call.price_missing", carrier: "telnyx", callId: "call_1", providerCallId: "rec_1", reason: "not_usd", priceUnit: "eur" }]);
    });

    it("warns and skips when the carrier still lists no call at the end of the wait", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.mocked(loadLiveCallForPricing).mockResolvedValue({ startedAt: new Date(), callerPhone: "+14165550134", carrier: "telnyx", dialled: [] });
      const findLiveCallCost = vi.fn().mockResolvedValue(undefined);
      await expect(handleJob(liveJob(), { domain, telephony: telnyxTelephony(findLiveCallCost) }, { queuedAtMs: Date.now() - minutes(7 * 60) })).resolves.toEqual({ status: "skipped", entityId: "call_1" });
      expect(recordCallProviderPricing).not.toHaveBeenCalled();
      expect(warnings(warn)).toEqual([{ event: "call.price_missing", carrier: "telnyx", callId: "call_1", reason: "no_carrier_call" }]);
    });
  });

  it("runs the tenant-scoped daily operator summary job", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };
    vi.mocked(queueDailyOperatorSummaries).mockResolvedValue({ eligible: 1, queued: 1 });

    const result = await handleJob({ ...notificationJob({}), type: "notification.dailySummary", queue: "maintenance", businessId }, { domain });

    expect(result).toEqual({ status: "completed", entityId: `${businessId}:1` });
    expect(queueDailyOperatorSummaries).toHaveBeenCalledWith(domain, { businessId });
  });

  it("emits workflow.started for an event-driven business-scoped job", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };

    await handleJob({ ...notificationJob({}), businessId }, { domain });

    expect(recordProductEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      name: "workflow.started",
      businessId,
      properties: { workflowName: "notification.dispatch", scope: "business" },
    }));
    expect(recordProductEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "workflow.failed" }));
  });

  it("does not emit workflow.started for a scheduled maintenance tick", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };
    vi.mocked(queueDailyOperatorSummaries).mockResolvedValue({ eligible: 0, queued: 0 });

    const result = await handleJob({
      ...notificationJob({}),
      type: "notification.dailySummary",
      queue: "maintenance",
      businessId,
      scheduled: true,
      recurring: true,
    }, { domain });

    expect(result).toEqual({ status: "skipped", entityId: `${businessId}:0` });
    expect(recordProductEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "workflow.started" }));
  });

  it("does not make a scheduled telemetry flush generate telemetry about itself", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };
    const capture = vi.fn();
    vi.mocked(loadPendingProductEvents).mockResolvedValue([]);

    const result = await handleJob({
      ...notificationJob({}),
      type: "telemetry.flush",
      queue: "maintenance",
      businessId,
      scheduled: true,
      recurring: true,
    }, { domain, productAnalytics: { capture } });

    expect(result).toEqual({ status: "skipped", entityId: businessId });
    expect(capture).not.toHaveBeenCalled();
    expect(recordProductEvent).not.toHaveBeenCalled();
  });

  it("keeps workflow.started for delayed jobs whose type also has a recurring schedule", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };
    vi.mocked(queueDailyOperatorSummaries).mockResolvedValue({ eligible: 0, queued: 0 });

    await handleJob({
      ...notificationJob({}),
      type: "notification.dailySummary",
      queue: "maintenance",
      businessId,
      scheduled: true,
    }, { domain });

    expect(recordProductEvent).toHaveBeenCalledWith(domain, expect.objectContaining({
      name: "workflow.started",
      businessId,
      properties: { workflowName: "notification.dailySummary", scope: "business" },
    }));
  });

  it("still emits workflow.failed when a scheduled maintenance job fails", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };
    const error = new Error("summary failed");
    vi.mocked(queueDailyOperatorSummaries).mockRejectedValueOnce(error);

    await expect(handleJob({
      ...notificationJob({}),
      type: "notification.dailySummary",
      queue: "maintenance",
      businessId,
      scheduled: true,
      recurring: true,
    }, { domain })).rejects.toThrow(error);

    expect(recordProductEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "workflow.started" }));
    expect(recordProductEvent).toHaveBeenCalledWith(domain, expect.objectContaining({
      name: "workflow.failed",
      businessId,
      properties: { workflowName: "notification.dailySummary", scope: "business" },
    }));
  });

  it("emits workflow.failed when a delivery job fails", async () => {
    const businessId = randomUUID();
    const notificationId = randomUUID();
    const domain = { db: undefined as never };
    const error = new Error("provider unavailable");
    vi.mocked(deliverOutbound).mockRejectedValueOnce(error);

    await expect(handleJob({ ...notificationJob({ notificationId }), businessId }, { domain })).rejects.toThrow(error);

    expect(recordProductEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      name: "workflow.failed",
      businessId,
      properties: { workflowName: "notification.dispatch", scope: "business" },
    }));
  });

  it("does not emit durable workflow events for global jobs", async () => {
    const domain = { db: undefined as never };
    vi.mocked(expireProspectDemos).mockResolvedValue(0);

    await handleJob({
      jobId: randomUUID(),
      type: "prospectDemo.expire",
      queue: "maintenance",
      businessId: null,
      payload: {},
      trace: {},
      idempotencyKey: "prospect-demo-expiry",
      scheduled: true,
    }, { domain });

    expect(recordProductEvent).not.toHaveBeenCalled();
  });

  it("reports a business's overage to its partner's Stripe beside what the event owes Polar, and without Polar at all", async () => {
    const job = billingJob({ usageEventId: randomUUID() });
    const domain = { db: undefined as never, stripeConnect: new FakeStripeConnect() };
    vi.mocked(syncBusinessOverage).mockResolvedValue("synced");

    // A deployment with Stripe Connect and no Polar still reports it.
    expect(await handleJob(job, { domain })).toEqual({ status: "completed", entityId: job.payload.usageEventId });
    expect(syncBusinessOverage).toHaveBeenCalledWith(domain, { businessId: job.businessId, usageEventId: job.payload.usageEventId });

    // The same call can owe the partner's pool overage to Polar, which goes out in the same job.
    const partnerId = randomUUID();
    vi.mocked(loadPoolUsageEvent).mockResolvedValue({ id: String(job.payload.usageEventId), businessId: job.businessId!, usageKind: "voice_seconds", isFinal: true, syncStatus: "pending", createdAt: new Date("2026-10-20T15:00:00.000Z"), partnerId, overageQuantity: 600, overageCents: 200, customerId: "polar-partner-customer" });
    vi.mocked(markBillingUsageSynced).mockResolvedValue(true);
    const recordUsage = vi.fn().mockResolvedValue(undefined);
    expect(await handleJob(job, { domain, polar: { recordUsage } })).toEqual({ status: "completed", entityId: job.payload.usageEventId });
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ eventName: "billing.partner_pool_voice_overage", externalCustomerId: `partner:${partnerId}`, quantity: 200 }));

    // Without Stripe Connect there's no Stripe half at all.
    vi.mocked(syncBusinessOverage).mockClear();
    vi.mocked(loadPoolUsageEvent).mockResolvedValue(null);
    vi.mocked(loadBillingUsageEvent).mockResolvedValue(null);
    expect(await handleJob(job, { domain: { db: undefined as never }, polar: { recordUsage } })).toEqual({ status: "skipped", entityId: job.payload.usageEventId });
    expect(syncBusinessOverage).not.toHaveBeenCalled();

    // Overage no subscription can bill is skipped.
    vi.mocked(syncBusinessOverage).mockResolvedValue("skipped");
    expect(await handleJob(job, { domain })).toEqual({ status: "skipped", entityId: job.payload.usageEventId });
  });

  it("emits ops.billing.usage_sync_failed for Stripe when the partner's Stripe refuses a business's overage, and fails for a retry", async () => {
    const job = billingJob({ usageEventId: randomUUID() });
    const domain = { db: undefined as never, stripeConnect: new FakeStripeConnect() };
    const error = Object.assign(new Error("Stripe is unavailable."), { type: "StripeConnectionError" });
    vi.mocked(syncBusinessOverage).mockRejectedValue(error);
    // The same call also put usage past the partner's pool, which the host bills through Polar.
    const partnerId = randomUUID();
    vi.mocked(loadPoolUsageEvent).mockResolvedValue({ id: String(job.payload.usageEventId), businessId: job.businessId!, usageKind: "voice_seconds", isFinal: true, syncStatus: "pending", createdAt: new Date("2026-10-20T15:00:00.000Z"), partnerId, overageQuantity: 600, overageCents: 200, customerId: "polar-partner-customer" });
    vi.mocked(markBillingUsageSynced).mockResolvedValue(true);
    const recordUsage = vi.fn().mockResolvedValue(undefined);

    await expect(handleJob(job, { domain, polar: { recordUsage } })).rejects.toThrow(error);
    expect(recordProductEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      name: "ops.billing.usage_sync_failed",
      businessId: job.businessId,
      properties: { provider: "stripe" },
    }));
    // Polar's half still goes out, so a Stripe that keeps failing never holds back the host's own bill.
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ eventName: "billing.partner_pool_voice_overage", externalCustomerId: `partner:${partnerId}`, quantity: 200, idempotencyKey: `partner-pool:${job.payload.usageEventId}` }));
    expect(markBillingUsageSynced).toHaveBeenCalledWith(expect.anything(), { businessId: job.businessId, usageEventId: job.payload.usageEventId });
    expect(recordProductEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "ops.billing.usage_sync_failed", properties: { provider: "polar" } }));
  });

  it("still fails for a retry when Polar refuses a usage event the partner's Stripe took, and tries Stripe whatever Polar does", async () => {
    const job = billingJob({ usageEventId: randomUUID() });
    const domain = { db: undefined as never, stripeConnect: new FakeStripeConnect() };
    vi.mocked(syncBusinessOverage).mockResolvedValue("synced");
    const partnerId = randomUUID();
    vi.mocked(loadPoolUsageEvent).mockResolvedValue({ id: String(job.payload.usageEventId), businessId: job.businessId!, usageKind: "chat_ai_tokens", isFinal: true, syncStatus: "pending", createdAt: new Date("2026-10-20T15:00:00.000Z"), partnerId, overageQuantity: 1, overageCents: 2, customerId: "polar-partner-customer" });
    const error = new Error("Polar is unavailable.");
    const recordUsage = vi.fn().mockRejectedValue(error);

    await expect(handleJob(job, { domain, polar: { recordUsage } })).rejects.toThrow(error);
    expect(syncBusinessOverage).toHaveBeenCalledWith(domain, { businessId: job.businessId, usageEventId: job.payload.usageEventId });
    expect(recordProductEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "ops.billing.usage_sync_failed", properties: { provider: "polar" } }));
  });

  it("emits ops.billing.usage_sync_failed without fabricating a recovery event", async () => {
    const job = billingJob({ usageEventId: randomUUID() });
    const domain = { db: undefined as never };
    vi.mocked(loadBillingUsageEvent).mockResolvedValue({
      id: String(job.payload.usageEventId),
      sourceKey: "voice:call_1",
      isFinal: true,
      plan: "starter",
      businessId: job.businessId!,
      usageKind: "voice_seconds",
      quantity: 120,
      billableQuantity: null,
      billingIntervalAtRecordTime: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      syncStatus: "pending",
      billingKey: "business-key",
      customerId: "polar-customer-id",
    });
    const error = new Error("polar unavailable");
    const recordUsage = vi.fn().mockRejectedValue(error);

    await expect(handleJob(job, { domain, polar: { recordUsage } })).rejects.toThrow(error);

    expect(recordProductEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      name: "ops.billing.usage_sync_failed",
      businessId: job.businessId,
      properties: { provider: "polar" },
    }));
    expect(recordProductEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "ops.billing.usage_sync_recovered" }));
    expect(markBillingUsageSynced).not.toHaveBeenCalled();
  });

  it("retries Polar usage through an outage without spending the job's attempts", async () => {
    const job = billingJob({ usageEventId: randomUUID() });
    const domain = { db: undefined as never };
    vi.mocked(loadBillingUsageEvent).mockResolvedValue({
      id: String(job.payload.usageEventId),
      sourceKey: "voice:call_1",
      isFinal: true,
      plan: "starter",
      businessId: job.businessId!,
      usageKind: "voice_seconds",
      quantity: 120,
      billableQuantity: null,
      billingIntervalAtRecordTime: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      syncStatus: "pending",
      billingKey: "business-key",
      customerId: "polar-customer-id",
    });
    const recordUsage = vi.fn().mockRejectedValue(new PolarRequestError({ status: 503, transient: true }));

    await expect(handleJob(job, { domain, polar: { recordUsage } }, { queuedAtMs: Date.now() }))
      .resolves.toEqual({ status: "deferred", entityId: String(job.payload.usageEventId), retryAt: expect.any(Date) });
    expect(markBillingUsageSynced).not.toHaveBeenCalled();
  });

  it("fails Polar usage once the retry window has passed", async () => {
    const job = billingJob({ usageEventId: randomUUID() });
    const domain = { db: undefined as never };
    vi.mocked(loadBillingUsageEvent).mockResolvedValue({
      id: String(job.payload.usageEventId),
      sourceKey: "voice:call_1",
      isFinal: true,
      plan: "starter",
      businessId: job.businessId!,
      usageKind: "voice_seconds",
      quantity: 120,
      billableQuantity: null,
      billingIntervalAtRecordTime: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      syncStatus: "pending",
      billingKey: "business-key",
      customerId: "polar-customer-id",
    });
    const recordUsage = vi.fn().mockRejectedValue(new PolarRequestError({ status: 503, transient: true }));

    await expect(handleJob(job, { domain, polar: { recordUsage } }, { queuedAtMs: Date.now() - 21 * 60_000 })).rejects.toThrow("status 503");
    expect(markBillingUsageSynced).not.toHaveBeenCalled();
  });

  it("samples a tenant outbox backlog and records a durable product event only when non-empty", async () => {
    const businessId = randomUUID();
    const domain = { db: undefined as never };
    const backlogJob = {
      jobId: randomUUID(),
      type: "outbox.backlogSample" as const,
      queue: "maintenance" as const,
      businessId,
      payload: {},
      trace: {},
      idempotencyKey: `test:${randomUUID()}`,
      scheduled: true,
      recurring: true,
    };

    vi.mocked(countPublishableOutboxMessages).mockResolvedValue(0);
    const idle = await handleJob(backlogJob, { domain });

    expect(idle).toEqual({ status: "skipped", entityId: `${businessId}:0` });
    expect(countPublishableOutboxMessages).toHaveBeenCalledWith(domain, { businessId });
    expect(recordProductEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "ops.outbox.backlog_sample" }));

    vi.mocked(countPublishableOutboxMessages).mockResolvedValue(4);
    const backlogged = await handleJob(backlogJob, { domain });

    expect(backlogged).toEqual({ status: "completed", entityId: `${businessId}:1_9` });
    expect(recordProductEvent).toHaveBeenCalledWith(domain, expect.objectContaining({
      name: "ops.outbox.backlog_sample",
      businessId,
      distinctId: `system:business:${businessId}`,
      actorType: "worker",
      properties: { backlogBucket: "1_9" },
    }));
  });
});

/** The Twilio adapter over a fake Twilio client, built after the test's env stubs. */
function twilioTelephony(twilio: Record<string, unknown>, env: Record<string, string> = {}) {
  return createTelephony({ ...process.env, TWILIO_ACCOUNT_SID: "AC_test", TWILIO_AUTH_TOKEN: "secret", ...env }, { twilio: (env) => createTwilioCarrier(env, twilio as never), telnyx: () => undefined });
}
