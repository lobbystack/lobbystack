import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { agents, billingAccounts, businesses, createDatabaseClient, onboardingNumberClaimEvents, phoneNumbers, users, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { orderExtraNumberClaim } from "./extraNumbers";
import { claimNumberProvisioning, completeNumberProvisioning, orderOnboardingNumberClaim, orderReplacementNumberClaim, type AssignedNumberProvider } from "./phoneNumbers";
import { createBusiness } from "./tenancy";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Reliability integration tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });

const claimTokenSecret = "city-order-integration-secret";

async function rollbackTest(run: (tx: DatabaseTransaction) => Promise<void>) {
  const rollback = new Error("rollback test fixture");
  try {
    await client!.db.transaction(async (tx) => {
      await run(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

// Security-definer functions trust session_user, so switch it rather than the current role.
async function as<T>(tx: DatabaseTransaction, role: "lobbystack_app" | "lobbystack_worker", run: (db: Database) => Promise<T>): Promise<T> {
  await tx.execute(sql.raw(`set local session authorization ${role}`));
  try {
    return await run(tx as unknown as Database);
  } finally {
    await tx.execute(sql`reset session authorization`);
  }
}

/** A fictional Novi Sad landline, so tests running at once never share one. */
function serbianNumber(): string {
  return `+38121${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
}

/** A Serbian owner's business on the number step, on a paid plan. */
async function serbianBusiness(tx: DatabaseTransaction) {
  const userId = randomUUID();
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Milica Owner", emailVerified: true });
  await tx.execute(sql`set local role lobbystack_app`);
  const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: `Example Barbers ${randomUUID()}`, timezone: "Europe/Belgrade", businessType: "barbershop", browserTimezone: "Europe/Belgrade" });
  await tx.execute(sql`reset role`);
  await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
  await tx.delete(billingAccounts).where(eq(billingAccounts.businessId, businessId));
  await tx.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, plan: "starter", subscriptionState: "active" });
  return { userId, businessId };
}

/** A carrier that lists Novi Sad and assigns a fresh number to each order. */
function carrier(reusable: Array<{ carrier: "zadarma"; providerPhoneId: string; e164: string }> = []) {
  const provider = {
    assignsOnOrder: (countryCode: string) => countryCode === "RS",
    listCities: vi.fn(async () => ["Novi Sad", "Beograd"]),
    listReusable: vi.fn(async () => reusable),
    take: vi.fn(async () => undefined),
    order: vi.fn(async () => {
      const e164 = serbianNumber();
      return { carrier: "zadarma" as const, providerPhoneId: e164.slice(1), e164 };
    }),
    release: vi.fn(async () => undefined),
  };
  return provider satisfies AssignedNumberProvider;
}

function order(tx: DatabaseTransaction, owner: { userId: string; businessId: string }, provider: AssignedNumberProvider, overrides: { city?: string; idempotencyKey?: string } = {}) {
  return as(tx, "lobbystack_app", async (db) => await orderOnboardingNumberClaim({ db }, {
    ...owner,
    selection: { countryCode: "RS", kind: "local", city: overrides.city ?? "Novi Sad" },
    claimTokenSecret,
    idempotencyKey: overrides.idempotencyKey ?? randomUUID(),
    ipCountry: "RS",
    browserTimezone: "Europe/Belgrade",
    deviceHash: null,
  }, provider));
}

/** Buys the claim's number the way the worker does, under the carrier's id for it. */
async function buy(tx: DatabaseTransaction, businessId: string, claimId: string, providerPhoneId?: string): Promise<string> {
  return await as(tx, "lobbystack_worker", async (db) => {
    const claim = await claimNumberProvisioning({ db }, { businessId, claimId });
    return await completeNumberProvisioning({ db }, { businessId, claimId, carrier: "zadarma", e164: claim!.e164, providerPhoneId: providerPhoneId ?? claim!.e164.slice(1), voiceUrl: `sip:${claim!.e164.slice(1)}@sip.example.test` });
  });
}

/** City orders already counted against today's cap, by every business: claims for numbers no claim had before, failed ones included. */
async function cityOrdersToday(tx: DatabaseTransaction): Promise<number> {
  const result = await tx.execute<{ count: number }>(sql`
    select count(*)::int as count from public.onboarding_number_claim_events claim
    where claim.selection_context ? 'city' and claim.reserved_at >= now() - interval '1 day'
      and not exists (select 1 from public.onboarding_number_claim_events earlier where earlier.requested_e164 = claim.requested_e164 and earlier.reserved_at < claim.reserved_at)`);
  return result.rows[0]!.count;
}

beforeEach(() => {
  vi.stubEnv("TELEPHONY_NUMBERS", "RS:zadarma");
  vi.stubEnv("ZADARMA_DOCUMENTS_GROUP_ID", "5");
  vi.stubEnv("NUMBER_ORDERS_PER_DAY", "1000");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe.skipIf(!client)("ordering a number by city", { timeout: 30_000 }, () => {
  it("orders in the listed city once per key, and reserves the claim for the number the carrier assigned", async () => {
    await rollbackTest(async (tx) => {
      const owner = await serbianBusiness(tx);
      const provider = carrier();
      const claimId = await order(tx, owner, provider, { idempotencyKey: "same-key" });
      expect(await order(tx, owner, provider, { idempotencyKey: "same-key" })).toBe(claimId);
      expect(provider.order).toHaveBeenCalledOnce();
      expect(provider.order).toHaveBeenCalledWith({ countryCode: "RS", kind: "local", city: "Novi Sad", label: `LobbyStack ${owner.businessId}` });
      const assigned = await provider.order.mock.results[0]!.value as { e164: string };
      const [claim] = await tx.select({ e164: onboardingNumberClaimEvents.requestedE164, selection: onboardingNumberClaimEvents.selectionContext }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.id, claimId));
      expect(claim).toEqual({ e164: assigned.e164, selection: expect.objectContaining({ countryCode: "RS", city: "Novi Sad" }) });
    });
  });

  it("runs the claim's checks before ordering, so a business with a claim in flight orders nothing", async () => {
    await rollbackTest(async (tx) => {
      const owner = await serbianBusiness(tx);
      const provider = carrier();
      await order(tx, owner, provider);
      // Put the business back on the number step, so only the claim in flight stands in the way.
      await tx.update(businesses).set({ onboardingStage: "phone_number" }).where(eq(businesses.id, owner.businessId));
      await expect(order(tx, owner, provider)).rejects.toMatchObject({ code: "number_claim_in_progress" });
      expect(provider.order).toHaveBeenCalledOnce();
      expect(provider.release).not.toHaveBeenCalled();
    });
  });

  it("orders only in a city the carrier lists, matched exactly", async () => {
    await rollbackTest(async (tx) => {
      const owner = await serbianBusiness(tx);
      const provider = carrier();
      await expect(order(tx, owner, provider, { city: "Novi" })).rejects.toMatchObject({ status: 400, code: "city_unknown" });
      await expect(order(tx, owner, provider, { city: "novi sad" })).rejects.toMatchObject({ status: 400, code: "city_unknown" });
      expect(provider.order).not.toHaveBeenCalled();
    });
  });

  it("refuses an order past the day's cap without calling the carrier", async () => {
    await rollbackTest(async (tx) => {
      const owner = await serbianBusiness(tx);
      vi.stubEnv("NUMBER_ORDERS_PER_DAY", String(await cityOrdersToday(tx)));
      const provider = carrier();
      const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(order(tx, owner, provider)).rejects.toMatchObject({ status: 503, code: "number_carrier_unavailable" });
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("daily_cap_reached"));
      logged.mockRestore();
      expect(provider.order).not.toHaveBeenCalled();
      expect(await tx.select({ id: onboardingNumberClaimEvents.id }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.businessId, owner.businessId))).toEqual([]);
    });
  });

  it("counts every number the carrier ordered against the day's cap, a failed claim's too, but not a held number given out again", async () => {
    await rollbackTest(async (tx) => {
      const before = await cityOrdersToday(tx);
      const first = await serbianBusiness(tx);
      const firstClaim = await order(tx, first, carrier());
      // Each order commits on its own, so the first claim is earlier than the next. In this one transaction now() doesn't move.
      await tx.update(onboardingNumberClaimEvents).set({ reservedAt: sql`now() - interval '1 minute'` }).where(eq(onboardingNumberClaimEvents.id, firstClaim));
      const numberId = await buy(tx, first.businessId, firstClaim);
      const [bought] = await tx.select({ e164: phoneNumbers.e164, providerPhoneId: phoneNumbers.providerPhoneId }).from(phoneNumbers).where(eq(phoneNumbers.id, numberId));
      await tx.update(phoneNumbers).set({ status: "reclaimed", voiceEnabled: false, smsEnabled: false }).where(eq(phoneNumbers.id, numberId));
      const reusing = carrier([{ carrier: "zadarma", providerPhoneId: bought!.providerPhoneId!, e164: bought!.e164 }]);
      await order(tx, await serbianBusiness(tx), reusing);
      expect(reusing.take).toHaveBeenCalledOnce();
      const failedClaim = await order(tx, await serbianBusiness(tx), carrier());
      await tx.update(onboardingNumberClaimEvents).set({ status: "failed" }).where(eq(onboardingNumberClaimEvents.id, failedClaim));
      expect(await cityOrdersToday(tx)).toBe(before + 2);

      // The first order and the failed one count. With a cap of two, the next order is refused.
      vi.stubEnv("NUMBER_ORDERS_PER_DAY", String(before + 2));
      const refused = carrier();
      const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(order(tx, await serbianBusiness(tx), refused)).rejects.toMatchObject({ status: 503, code: "number_carrier_unavailable" });
      logged.mockRestore();
      expect(refused.order).not.toHaveBeenCalled();

      // The held number given out again doesn't count, so a cap of three leaves room for one more.
      vi.stubEnv("NUMBER_ORDERS_PER_DAY", String(before + 3));
      const provider = carrier();
      await order(tx, await serbianBusiness(tx), provider);
      expect(provider.order).toHaveBeenCalledOnce();
    });
  });

  it("gives a released number to another business, which buys it under the same carrier id", async () => {
    await rollbackTest(async (tx) => {
      const first = await serbianBusiness(tx);
      const firstClaim = await order(tx, first, carrier());
      const numberId = await buy(tx, first.businessId, firstClaim);
      const [bought] = await tx.select({ e164: phoneNumbers.e164, providerPhoneId: phoneNumbers.providerPhoneId }).from(phoneNumbers).where(eq(phoneNumbers.id, numberId));
      // The first business lets the number go, and the account keeps it.
      await tx.update(phoneNumbers).set({ status: "reclaimed", voiceEnabled: false, smsEnabled: false }).where(eq(phoneNumbers.id, numberId));

      const second = await serbianBusiness(tx);
      const provider = carrier([{ carrier: "zadarma", providerPhoneId: bought!.providerPhoneId!, e164: bought!.e164 }]);
      const secondClaim = await order(tx, second, provider);
      expect(provider.take).toHaveBeenCalledWith(expect.objectContaining({ carrier: "zadarma", providerPhoneId: bought!.providerPhoneId }));
      expect(provider.order).not.toHaveBeenCalled();
      const secondNumberId = await buy(tx, second.businessId, secondClaim, bought!.providerPhoneId!);

      const rows = await tx.select({ businessId: phoneNumbers.businessId, status: phoneNumbers.status }).from(phoneNumbers).where(eq(phoneNumbers.providerPhoneId, bought!.providerPhoneId!));
      expect(rows).toEqual(expect.arrayContaining([{ businessId: first.businessId, status: "reclaimed" }, { businessId: second.businessId, status: "active" }]));
      const claims = await tx.select({ id: onboardingNumberClaimEvents.id }).from(onboardingNumberClaimEvents).where(and(eq(onboardingNumberClaimEvents.providerPhoneId, bought!.providerPhoneId!), eq(onboardingNumberClaimEvents.status, "claimed")));
      expect(claims.map((claim) => claim.id).sort()).toEqual([firstClaim, secondClaim].sort());
      expect(secondNumberId).not.toBe(numberId);
    });
  });

  it("skips a held number another business still uses, and orders a new one", async () => {
    await rollbackTest(async (tx) => {
      const first = await serbianBusiness(tx);
      const firstClaim = await order(tx, first, carrier());
      const numberId = await buy(tx, first.businessId, firstClaim);
      const [held] = await tx.select({ e164: phoneNumbers.e164, providerPhoneId: phoneNumbers.providerPhoneId }).from(phoneNumbers).where(eq(phoneNumbers.id, numberId));

      const second = await serbianBusiness(tx);
      const provider = carrier([{ carrier: "zadarma", providerPhoneId: held!.providerPhoneId!, e164: held!.e164 }]);
      await order(tx, second, provider);
      expect(provider.take).not.toHaveBeenCalled();
      expect(provider.order).toHaveBeenCalledOnce();
    });
  });

  it("skips a number another business has a claim in flight for, and orders a new one", async () => {
    await rollbackTest(async (tx) => {
      const first = await serbianBusiness(tx);
      const firstClaim = await order(tx, first, carrier());
      const [claimed] = await tx.select({ e164: onboardingNumberClaimEvents.requestedE164, status: onboardingNumberClaimEvents.status }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.id, firstClaim));
      expect(claimed!.status).toBe("reserved");

      const second = await serbianBusiness(tx);
      const provider = carrier([{ carrier: "zadarma", providerPhoneId: claimed!.e164.slice(1), e164: claimed!.e164 }]);
      await order(tx, second, provider);
      expect(provider.take).not.toHaveBeenCalled();
      expect(provider.order).toHaveBeenCalledOnce();
    });
  });

  it("replaces a business's number by city once, and orders nothing for a second replacement", async () => {
    await rollbackTest(async (tx) => {
      const owner = await serbianBusiness(tx);
      const numberId = await buy(tx, owner.businessId, await order(tx, owner, carrier()));
      await tx.update(businesses).set({ onboardingStage: "complete" }).where(eq(businesses.id, owner.businessId));
      const provider = carrier();
      const replace = () => as(tx, "lobbystack_app", async (db) => await orderReplacementNumberClaim({ db }, { ...owner, phoneNumberId: numberId, selection: { countryCode: "RS", kind: "local", city: "Beograd" }, claimTokenSecret, idempotencyKey: randomUUID(), ipCountry: "RS", browserTimezone: "Europe/Belgrade", deviceHash: null }, provider));
      const claimId = await replace();
      const [claim] = await tx.select({ purpose: onboardingNumberClaimEvents.purpose, replacing: onboardingNumberClaimEvents.replacingPhoneNumberId }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.id, claimId));
      expect(claim).toEqual({ purpose: "replacement", replacing: numberId });
      await expect(replace()).rejects.toMatchObject({ code: "replacement_already_reserved" });
      expect(provider.order).toHaveBeenCalledOnce();
      expect(provider.order).toHaveBeenCalledWith(expect.objectContaining({ city: "Beograd" }));
    });
  });

  it("orders no extra number for a business on Free, or for an agent that isn't the business's", async () => {
    await rollbackTest(async (tx) => {
      const owner = await serbianBusiness(tx);
      await buy(tx, owner.businessId, await order(tx, owner, carrier()));
      await tx.update(businesses).set({ onboardingStage: "complete" }).where(eq(businesses.id, owner.businessId));
      const [agent] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.businessId, owner.businessId)).limit(1);
      const provider = carrier();
      const extra = (agentId: string) => as(tx, "lobbystack_app", async (db) => await orderExtraNumberClaim({ db }, { ...owner, agentId, selection: { countryCode: "RS", kind: "local", city: "Novi Sad" }, claimTokenSecret, idempotencyKey: randomUUID(), ipCountry: "RS", browserTimezone: "Europe/Belgrade", deviceHash: null }, provider));
      await expect(extra(randomUUID())).rejects.toMatchObject({ code: "agent_not_found" });
      await tx.update(billingAccounts).set({ plan: "free_cloud" }).where(eq(billingAccounts.businessId, owner.businessId));
      await expect(extra(agent!.id)).rejects.toMatchObject({ code: "dedicated_number_requires_paid_plan" });
      expect(provider.order).not.toHaveBeenCalled();
    });
  });
});
