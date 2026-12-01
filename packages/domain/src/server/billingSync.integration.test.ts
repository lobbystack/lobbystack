import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { billingAccounts, businesses, createDatabaseClient, providerEvents, users, type Database, type DatabaseTransaction } from "@lobbystack/db";
import { reconcileBillingProviderEvent } from "./billing";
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

/** Runs each transaction as the role, as that runtime's own pool would. */
function asRole(tx: DatabaseTransaction, role: "lobbystack_worker" | "lobbystack_dispatcher" | "lobbystack_app"): Database {
  return { transaction: async (run: (inner: DatabaseTransaction) => Promise<unknown>) => await tx.transaction(async (inner) => {
    await inner.execute(sql.raw(`set local role ${role}`));
    const result = await run(inner);
    await inner.execute(sql`reset role`);
    return result;
  }) } as unknown as Database;
}

type Account = { plan: string; subscriptionState: string; subscriptionId: string; source?: string; planKeptByHand?: boolean; currentPeriodEnd?: Date };

async function businessWith(tx: DatabaseTransaction, account: Account): Promise<string> {
  const userId = randomUUID();
  const email = `${randomUUID()}@example.invalid`;
  await tx.insert(users).values({ id: userId, email, normalizedEmail: email, name: "Sam Owner" });
  const { businessId } = await createBusiness({ db: asRole(tx, "lobbystack_app") }, { userId, name: `Acme ${randomUUID()}`, timezone: "UTC", businessType: "test" });
  const values = { billingInterval: "monthly", currentPeriodEnd: new Date("2026-06-12T00:00:00.000Z"), ...account };
  await tx.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, ...values }).onConflictDoUpdate({ target: billingAccounts.businessId, set: values });
  return businessId;
}

async function accountOf(tx: DatabaseTransaction, businessId: string) {
  return (await tx.select({ plan: billingAccounts.plan, subscriptionState: billingAccounts.subscriptionState, currentPeriodEnd: billingAccounts.currentPeriodEnd, source: billingAccounts.source }).from(billingAccounts).where(eq(billingAccounts.businessId, businessId)))[0];
}

describe.skipIf(!testUrl)("a plan kept by hand against PostgreSQL", () => {
  it("leaves a plan kept by hand alone when a Polar webhook ends its subscription", async () => {
    await rollbackTest(async (tx) => {
      const kept = await businessWith(tx, { plan: "pro", subscriptionState: "active", subscriptionId: "sub-kept", planKeptByHand: true });
      const [event] = await tx.insert(providerEvents).values({ provider: "polar", providerEventId: `evt-${randomUUID()}`, eventType: "subscription.revoked", businessId: kept, payload: { billingKey: "business:other", customerId: "cust-other", subscriptionId: "sub-kept", subscriptionState: "canceled", plan: "starter", subscriptionModifiedAt: "2026-11-30T00:00:00.000Z" } }).returning({ id: providerEvents.id });
      await reconcileBillingProviderEvent({ db: asRole(tx, "lobbystack_worker") }, { businessId: kept, providerEventId: event!.id });
      expect(await accountOf(tx, kept)).toMatchObject({ plan: "pro", subscriptionState: "active" });
      const [account] = await tx.select({ billingKey: billingAccounts.billingKey, customerId: billingAccounts.customerId }).from(billingAccounts).where(eq(billingAccounts.businessId, kept));
      expect(account).toEqual({ billingKey: `business:${kept}`, customerId: null });
      expect((await tx.select({ status: providerEvents.status }).from(providerEvents).where(eq(providerEvents.id, event!.id)))[0]?.status).toBe("processed");
    });
  });
});

describe.skipIf(!testUrl)("migration 0232", () => {
  it("keeps the production site's own business on its plan by hand, and only the system actor changes the flag", async () => {
    await rollbackTest(async (tx) => {
      const house = await businessWith(tx, { plan: "pro", subscriptionState: "active", subscriptionId: "sub-house" });
      const other = await businessWith(tx, { plan: "pro", subscriptionState: "active", subscriptionId: "sub-other" });
      await tx.update(businesses).set({ slug: "lobbystack-mp35s9y1" }).where(eq(businesses.id, house));
      // The migration again, now that a business has the slug. It's idempotent.
      await tx.execute(sql.raw(readFileSync(fileURLToPath(new URL("../../../db/migrations/0232_billing_plan_kept_by_hand.sql", import.meta.url)), "utf8")));
      const flag = async (businessId: string) => (await tx.select({ kept: billingAccounts.planKeptByHand }).from(billingAccounts).where(eq(billingAccounts.businessId, businessId)))[0]?.kept;
      expect(await flag(house)).toBe(true);
      expect(await flag(other)).toBe(false);

      await expect(tx.transaction(async (inner) => {
        await inner.execute(sql`set local role lobbystack_app`);
        await inner.execute(sql`select set_config('app.business_id', ${other}, true), set_config('app.actor_type', 'worker', true)`);
        await inner.update(billingAccounts).set({ planKeptByHand: true }).where(eq(billingAccounts.businessId, other));
      })).rejects.toMatchObject({ cause: expect.objectContaining({ code: "42501", message: "package_billing_locked" }) });
      expect(await flag(other)).toBe(false);
    });
  });
});
