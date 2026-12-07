import { createHash, randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabaseClient, outboxMessages, partnerBillingAccounts, partners, users, type Database, type DatabaseTransaction } from "@lobbystack/db";
import { FakeStripeConnect } from "@lobbystack/providers/stripe/fakeStripeConnect";

import { forgetCachedBrands } from "./brands";
import { createPartnerDemo } from "./demos";
import { acceptPartnerInvitation, createPartnerBusiness, hashPartnerToken, invitePartnerMember, savePartnerBrand, signUpPartner, type PartnerMemberActor } from "./partners";
import { getPartnerSetupGuide, setPartnerSetupStepsSkipped } from "./partnerSetup";
import { createPartnerPackage, recordStripeConnectEvent, startPartnerStripeOnboarding } from "./partnerStripe";
import { acceptInvitation } from "./tenancy";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Partner setup guide integration tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });

const TIER_PRODUCTS = ["STARTER", "GROWTH", "SCALE"].flatMap((tier) => ["MONTHLY", "ANNUAL"].map((interval) => `POLAR_PARTNER_${tier}_${interval}_PRODUCT_ID`));

beforeEach(() => {
  vi.stubEnv("DEPLOYMENT_MODE", "cloud");
  vi.stubEnv("PARTNER_SIGNUP", "open");
  // A subdomain at signup lets the partner create businesses and demos.
  vi.stubEnv("PARTNER_BASE_DOMAIN", "portal.example.test");
  vi.stubEnv("APP_BASE_URL", "https://desk.example.test");
  vi.stubEnv("MARKETING_HOSTS", "");
  vi.stubEnv("EMAIL_FROM", "Front Desk <no-reply@desk.example.test>");
  for (const name of TIER_PRODUCTS) vi.stubEnv(name, `prod_${name.toLowerCase()}`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  forgetCachedBrands();
});

async function rollbackTest(run: (tx: DatabaseTransaction) => Promise<void>) {
  const rollback = new Error("rollback test fixture");
  await expect(client!.db.transaction(async (tx) => {
    await run(tx);
    throw rollback;
  })).rejects.toBe(rollback);
}

type Person = { userId: string; email: string };

/** Accounts made as the migrator; every call after this runs as the app role. */
async function people(tx: DatabaseTransaction, count: number): Promise<Person[]> {
  const made = Array.from({ length: count }, () => {
    const userId = randomUUID();
    return { userId, email: `${userId}@example.invalid` };
  });
  await tx.execute(sql`reset role`);
  await tx.insert(users).values(made.map((person) => ({ id: person.userId, email: person.email, normalizedEmail: person.email, name: `Person ${person.userId.slice(0, 4)}`, emailVerified: true })));
  await tx.execute(sql`set local role lobbystack_app`);
  return made;
}

/** Reads or writes as the migrator, then goes back to the app role. */
async function asMigrator<T>(tx: DatabaseTransaction, run: () => Promise<T>): Promise<T> {
  await tx.execute(sql`reset role`);
  try {
    return await run();
  } finally {
    await tx.execute(sql`set local role lobbystack_app`);
  }
}

/** The token an invitation's email links with. */
async function linkToken(tx: DatabaseTransaction, invitationId: string): Promise<string> {
  const [message] = await asMigrator(tx, async () => await tx.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.aggregateId, invitationId), eq(outboxMessages.topic, "email.send"))));
  return new URL(String(message!.payload.url)).searchParams.get("token")!;
}

/** A partner with an owner, an admin and a member, on a deployment with Stripe Connect and tiers. */
async function partnerWithTeam(tx: DatabaseTransaction) {
  const [owner, admin, member, client] = await people(tx, 4);
  const stripe = new FakeStripeConnect();
  const context = { db: tx as unknown as Database, stripeConnect: stripe };
  const { partnerId } = await signUpPartner(context, { userId: owner!.userId, email: owner!.email, emailVerified: true, name: `Partner ${randomUUID().slice(0, 6)}` });
  const ownerActor: PartnerMemberActor = { kind: "member", partnerId, userId: owner!.userId, role: "owner" };
  const join = async (person: Person, role: "admin" | "member"): Promise<PartnerMemberActor> => {
    const { invitationId } = await invitePartnerMember(context, ownerActor, { email: person.email, role });
    await acceptPartnerInvitation(context, { userId: person.userId, tokenHash: hashPartnerToken(await linkToken(tx, invitationId)), email: person.email, emailVerified: true });
    return { kind: "member", partnerId, userId: person.userId, role };
  };
  return { context, stripe, partnerId, client: client!, owner: ownerActor, admin: await join(admin!, "admin"), member: await join(member!, "member") };
}

const statuses = (guide: { steps: Array<{ id: string; status: string }> }) => Object.fromEntries(guide.steps.map((step) => [step.id, step.status]));

async function refusal(promise: Promise<unknown>): Promise<{ status?: number | undefined; code?: string | undefined }> {
  return await promise.then(() => ({}), (error: { status?: number; code?: string }) => ({ status: error.status, code: error.code }));
}

describe.skipIf(!client)("the partner console's setup guide", () => {
  it("checks each step off from what the partner set up, and lists only what the person's role can do", async () => {
    await rollbackTest(async (tx) => {
      const team = await partnerWithTeam(tx);
      expect(await getPartnerSetupGuide(team.context, team.owner)).toEqual({
        steps: ["brand", "demo", "payments", "package", "business", "tier"].map((id) => ({ id, status: "needs setup" })),
        skippedSteps: [],
        ownerJoined: false,
      });
      expect((await getPartnerSetupGuide(team.context, team.admin)).steps.map((step) => step.id)).toEqual(["brand", "demo", "business"]);
      expect(await getPartnerSetupGuide(team.context, team.member)).toEqual({ steps: [], skippedSteps: [], ownerJoined: false });

      await savePartnerBrand(team.context, team.admin, { name: "Bright Desk", color: "#0f766e", termsUrl: null, privacyUrl: null, supportUrl: null, supportEmail: null });
      await createPartnerDemo(team.context, team.member, { name: "Harbor Dental", websiteUrl: "https://example.com", suggestedPrompts: ["What do you offer?"] });

      // Payments counts once Stripe lets the account take payments, and admins then see the package step.
      const { accountId } = await startPartnerStripeOnboarding(team.context, team.owner, { country: "CA", returnUrl: "https://desk.example.test/r", refreshUrl: "https://desk.example.test/f" });
      expect(statuses(await getPartnerSetupGuide(team.context, team.owner)).payments).toBe("needs setup");
      team.stripe.updateAccount(accountId, { currency: "CAD", detailsSubmitted: true, chargesEnabled: true, payoutsEnabled: true, disabledReason: null });
      const { body, signature } = team.stripe.delivery("account.updated", { accountId });
      await recordStripeConnectEvent(team.context, team.stripe.verifyWebhook(body, signature));
      expect((await getPartnerSetupGuide(team.context, team.admin)).steps.map((step) => step.id)).toEqual(["brand", "demo", "package", "business"]);
      await createPartnerPackage(team.context, team.admin, { name: "Front desk", monthlyPriceMinor: 14900, setupFeeMinor: null, voiceMinutes: 300, chats: 1000 });

      // A demo's business doesn't count as a client, but a business does, and its owner joining shows.
      expect(statuses(await getPartnerSetupGuide(team.context, team.owner)).business).toBe("needs setup");
      const { businessId, invitationId } = await createPartnerBusiness(team.context, team.owner, { name: "Pier Clinic", timezone: "America/Toronto", businessType: "dental", accessLevel: "full", ownerEmail: team.client.email });
      expect(businessId).toBeTruthy();
      expect((await getPartnerSetupGuide(team.context, team.owner)).ownerJoined).toBe(false);
      await acceptInvitation(team.context, { userId: team.client.userId, tokenHash: createHash("sha256").update(await linkToken(tx, invitationId)).digest("hex"), email: team.client.email, emailVerified: true });

      // Polar's reconcile records a live paid tier.
      await asMigrator(tx, async () => await tx.insert(partnerBillingAccounts).values({ partnerId: team.partnerId, billingKey: `partner:${team.partnerId}`, tier: "starter", billingInterval: "monthly", subscriptionState: "active", poolVoiceSeconds: 60_000, poolChats: 2_000, includedNumbers: 1 }));

      const guide = await getPartnerSetupGuide(team.context, team.owner);
      expect(statuses(guide)).toEqual({ brand: "complete", demo: "complete", payments: "complete", package: "complete", business: "complete", tier: "complete" });
      expect(guide.ownerJoined).toBe(true);
    });
  });

  it("keeps skipped steps for the whole team, lets only owners and admins skip, and reads a done step complete", async () => {
    await rollbackTest(async (tx) => {
      const team = await partnerWithTeam(tx);
      const skipped = await setPartnerSetupStepsSkipped(team.context, team.admin, { stepIds: ["payments", "package"], skipped: true });
      expect(skipped.skippedSteps).toEqual(["payments", "package"]);
      expect(statuses(await getPartnerSetupGuide(team.context, team.owner))).toMatchObject({ payments: "skipped", package: "skipped", brand: "needs setup" });

      expect(await refusal(setPartnerSetupStepsSkipped(team.context, team.member, { stepIds: ["brand"], skipped: true }))).toMatchObject({ status: 403 });
      expect(await refusal(setPartnerSetupStepsSkipped(team.context, team.owner, { stepIds: ["testCall"], skipped: true }))).toEqual({ status: 400, code: "invalid_request" });
      expect(await refusal(setPartnerSetupStepsSkipped(team.context, team.owner, { stepIds: [], skipped: true }))).toEqual({ status: 400, code: "invalid_request" });

      await setPartnerSetupStepsSkipped(team.context, team.owner, { stepIds: ["brand"], skipped: true });
      await savePartnerBrand(team.context, team.owner, { name: "Bright Desk", color: "#0f766e", termsUrl: null, privacyUrl: null, supportUrl: null, supportEmail: null });
      expect(statuses(await getPartnerSetupGuide(team.context, team.owner)).brand).toBe("complete");

      const restored = await setPartnerSetupStepsSkipped(team.context, team.owner, { stepIds: ["payments"], skipped: false });
      expect(restored.skippedSteps).toEqual(["package", "brand"]);
      const [stored] = await asMigrator(tx, async () => await tx.select({ skipped: partners.setupGuideSkippedSteps }).from(partners).where(eq(partners.id, team.partnerId)));
      expect(stored!.skipped).toEqual(["package", "brand"]);
    });
  });
});
