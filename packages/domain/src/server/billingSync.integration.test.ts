import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { billingAccounts, businesses, businessNotifications, createDatabaseClient, providerEvents, users, type Database, type DatabaseTransaction } from "@lobbystack/db";
import type { PolarSubscriptionSnapshot } from "@lobbystack/shared";
import { reconcileBillingProviderEvent } from "./billing";
import { syncPolarBilling, type BillingSyncMode } from "./billingSync";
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

function polar(businessId: string, subscriptionId: string, overrides: Partial<PolarSubscriptionSnapshot>): PolarSubscriptionSnapshot {
  return { id: subscriptionId, status: "active", productId: "prod-pro", customerId: `cust-${subscriptionId}`, customerExternalId: `business:${businessId}`, customerMetadata: {}, currentPeriodEnd: "2030-01-12T00:00:00.000Z", startedAt: "2026-01-12T00:00:00.000Z", endedAt: null, endsAt: null, modifiedAt: "2026-11-30T00:00:00.000Z", cancelAtPeriodEnd: false, ...overrides };
}

const ended = { status: "canceled", currentPeriodEnd: "2026-06-12T00:00:00.000Z", endedAt: "2026-06-12T00:00:00.000Z" };

async function sync(tx: DatabaseTransaction, mode: BillingSyncMode, subscriptions: PolarSubscriptionSnapshot[]) {
  return await syncPolarBilling({ db: asRole(tx, "lobbystack_worker") }, {
    mode,
    dispatcher: asRole(tx, "lobbystack_dispatcher"),
    polar: { listSubscriptions: async () => ({ items: subscriptions, totalCount: subscriptions.length, maxPage: 1 }) },
    env: { POLAR_PRO_MONTHLY_PRODUCT_ID: "prod-pro" },
  });
}

async function accountOf(tx: DatabaseTransaction, businessId: string) {
  return (await tx.select({ plan: billingAccounts.plan, subscriptionState: billingAccounts.subscriptionState, currentPeriodEnd: billingAccounts.currentPeriodEnd, source: billingAccounts.source }).from(billingAccounts).where(eq(billingAccounts.businessId, businessId)))[0];
}

const eventsOf = async (tx: DatabaseTransaction, businessId: string) => await tx.select({ id: providerEvents.id }).from(providerEvents).where(eq(providerEvents.businessId, businessId));

describe.skipIf(!testUrl)("the Polar billing sync against PostgreSQL", () => {
  async function fixture(tx: DatabaseTransaction) {
    const stale = await businessWith(tx, { plan: "pro", subscriptionState: "active", subscriptionId: "sub-stale" });
    const lapsed = await businessWith(tx, { plan: "pro", subscriptionState: "canceled", subscriptionId: "sub-back" });
    const pastDue = await businessWith(tx, { plan: "pro", subscriptionState: "active", subscriptionId: "sub-due", currentPeriodEnd: new Date("2030-01-12T00:00:00.000Z") });
    const managed = await businessWith(tx, { plan: "enterprise", subscriptionState: "active", subscriptionId: "sub-managed", source: "managed" });
    const kept = await businessWith(tx, { plan: "pro", subscriptionState: "active", subscriptionId: "sub-kept", planKeptByHand: true });
    const subscriptions = [
      polar(stale, "sub-stale", ended),
      polar(lapsed, "sub-back", {}),
      polar(pastDue, "sub-due", { status: "past_due" }),
      polar(managed, "sub-managed", ended),
      polar(kept, "sub-kept", ended),
    ];
    return { stale, lapsed, pastDue, managed, kept, subscriptions };
  }

  it("only reports in report mode, and lists managed plans and plans kept by hand as skipped", async () => {
    await rollbackTest(async (tx) => {
      const { stale, lapsed, pastDue, managed, kept, subscriptions } = await fixture(tx);
      const before = await Promise.all([stale, lapsed, pastDue, managed, kept].map(async (id) => await accountOf(tx, id)));
      const { mode, report, applied } = await sync(tx, "report", subscriptions);
      expect({ mode, applied }).toEqual({ mode: "report", applied: 0 });
      const row = (businessId: string) => report.rows.find((candidate) => candidate.businessId === businessId);
      expect(row(stale)?.change).toMatchObject({ state: "canceled", plan: null });
      expect(row(lapsed)?.change).toMatchObject({ state: "active", plan: "pro" });
      expect(row(pastDue)?.change).toMatchObject({ state: "past_due", plan: "pro" });
      expect(row(managed)).toBeUndefined();
      expect(row(kept)).toMatchObject({ skipped: "plan kept by hand", change: null, reasons: ["ended in Polar but live in app"] });
      expect(await Promise.all([stale, lapsed, pastDue, managed, kept].map(async (id) => await accountOf(tx, id)))).toEqual(before);
      for (const id of [stale, lapsed, pastDue, managed, kept]) expect(await eventsOf(tx, id)).toEqual([]);
    });
  });

  it("applies Polar's state in apply mode, keeps a past-due plan with one notice, and leaves skipped plans alone", async () => {
    await rollbackTest(async (tx) => {
      const { stale, lapsed, pastDue, managed, kept, subscriptions } = await fixture(tx);
      const first = await sync(tx, "apply", subscriptions);
      expect(first.applied).toBe(3);
      expect(await accountOf(tx, stale)).toMatchObject({ plan: "pro", subscriptionState: "canceled" });
      expect(await accountOf(tx, lapsed)).toMatchObject({ plan: "pro", subscriptionState: "active", currentPeriodEnd: new Date("2030-01-12T00:00:00.000Z") });
      expect(await accountOf(tx, pastDue)).toMatchObject({ plan: "pro", subscriptionState: "past_due" });
      expect(await accountOf(tx, managed)).toMatchObject({ plan: "enterprise", subscriptionState: "active", source: "managed" });
      expect(await accountOf(tx, kept)).toMatchObject({ plan: "pro", subscriptionState: "active", currentPeriodEnd: new Date("2026-06-12T00:00:00.000Z") });
      expect(await eventsOf(tx, managed)).toEqual([]);
      expect(await eventsOf(tx, kept)).toEqual([]);

      const notices = async () => await tx.select({ kind: businessNotifications.kind }).from(businessNotifications).where(and(eq(businessNotifications.businessId, pastDue), eq(businessNotifications.kind, "payment_failed")));
      expect(await notices()).toHaveLength(1);
      // The next day's run finds nothing new to apply and posts no second notice.
      const second = await sync(tx, "apply", subscriptions);
      expect(second.applied).toBe(0);
      expect(await notices()).toHaveLength(1);
      expect(await eventsOf(tx, pastDue)).toHaveLength(1);
    });
  });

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
