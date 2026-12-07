import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { agents, businesses, createDatabaseClient, outboxMessages, withBusinessTransaction } from "@lobbystack/db";
import { apiBusinessSchema, SNAPSHOT_SCHEMA_VERSION } from "@lobbystack/shared";

import { snapshotForAgent } from "../snapshot";
import { loadLatestBusinessSnapshot, refreshBusinessSnapshot } from "./knowledge";
import { loadPronunciationsInTransaction, PronunciationsInvalidError, replacePronunciationsInTransaction } from "./pronunciations";
import { PublicApiError } from "./publicApi/errors";
import { getBusinessForApi, updateBusinessForApi } from "./publicApi/operations";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Reliability integration tests require a dedicated local test database.");
  }
}

function roleUrl(role: string): string {
  const url = new URL(testUrl!);
  url.searchParams.set("options", `-c role=${role}`);
  return url.toString();
}

const admin = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
// The dashboard and /api/v1 both save through roles bound by row-level security.
const worker = testUrl ? createDatabaseClient("lobbystack_worker", { DATABASE_URL: roleUrl("lobbystack_worker") }) : undefined;
afterAll(async () => { await Promise.all([admin?.pool.end(), worker?.pool.end()]); });

describe.skipIf(!admin)("business pronunciations", () => {
  let businessId: string;
  let otherId: string;

  const inBusiness = <T>(id: string, run: Parameters<typeof withBusinessTransaction<T>>[2]) => withBusinessTransaction(worker!.db, { businessId: id, actorType: "worker" }, run);
  const refreshes = async (id: string) => (await admin!.db.select().from(outboxMessages).where(and(eq(outboxMessages.businessId, id), eq(outboxMessages.topic, "snapshot.refresh")))).length;

  beforeEach(async () => {
    businessId = randomUUID();
    otherId = randomUUID();
    for (const id of [businessId, otherId]) {
      await admin!.db.insert(businesses).values({ id, slug: `pronunciations-${id}`, name: "Nguyen Dental", timezone: "UTC", businessType: "test" });
      await admin!.db.insert(agents).values({ businessId: id, isDefault: true, greeting: "Hi", tone: "warm", bookingPolicy: "Book", transferMode: "never", bookingMode: "instant" });
    }
  });

  afterEach(async () => {
    await admin!.db.delete(businesses).where(sql`${businesses.id} in (${businessId}, ${otherId})`);
  });

  it("starts empty, saves a tidied list and refreshes the snapshot only on a change", async () => {
    expect(await inBusiness(businessId, (tx) => loadPronunciationsInTransaction(tx, businessId))).toEqual([]);
    const saved = await inBusiness(businessId, (tx) => replacePronunciationsInTransaction(tx, { businessId, pronunciations: [{ word: " Nguyen ", sayAs: "win" }, { word: "Arbutus St", sayAs: "ar-BYOO-tus street" }] }));
    expect(saved).toEqual({ changed: true, pronunciations: [{ word: "Nguyen", sayAs: "win" }, { word: "Arbutus St", sayAs: "ar-BYOO-tus street" }] });
    expect(await refreshes(businessId)).toBe(1);

    const again = await inBusiness(businessId, (tx) => replacePronunciationsInTransaction(tx, { businessId, pronunciations: saved.pronunciations }));
    expect(again.changed).toBe(false);
    expect(await refreshes(businessId)).toBe(1);
    expect(await inBusiness(businessId, (tx) => loadPronunciationsInTransaction(tx, businessId))).toEqual(saved.pronunciations);
  });

  it("changes nothing when the list can't be saved", async () => {
    await inBusiness(businessId, (tx) => replacePronunciationsInTransaction(tx, { businessId, pronunciations: [{ word: "Nguyen", sayAs: "win" }] }));
    await expect(inBusiness(businessId, (tx) => replacePronunciationsInTransaction(tx, { businessId, pronunciations: [{ word: "Kyiv", sayAs: "KEE-iv" }, { word: "KYIV", sayAs: "other" }] }))).rejects.toBeInstanceOf(PronunciationsInvalidError);
    expect(await inBusiness(businessId, (tx) => loadPronunciationsInTransaction(tx, businessId))).toEqual([{ word: "Nguyen", sayAs: "win" }]);
  });

  it("keeps each business to its own list", async () => {
    await inBusiness(otherId, (tx) => replacePronunciationsInTransaction(tx, { businessId: otherId, pronunciations: [{ word: "Kyiv", sayAs: "KEE-iv" }] }));
    // Another business's context can neither read nor write this one.
    expect(await inBusiness(businessId, (tx) => loadPronunciationsInTransaction(tx, otherId))).toEqual([]);
    await expect(inBusiness(businessId, (tx) => replacePronunciationsInTransaction(tx, { businessId: otherId, pronunciations: [] }))).rejects.toMatchObject({ status: 404 });
    expect(await inBusiness(otherId, (tx) => loadPronunciationsInTransaction(tx, otherId))).toEqual([{ word: "Kyiv", sayAs: "KEE-iv" }]);
  });

  it("puts the list in the snapshot every agent reads, and leaves it out when empty", async () => {
    await refreshBusinessSnapshot({ db: admin!.db }, { businessId });
    expect((await loadLatestBusinessSnapshot({ db: admin!.db }, { businessId }))?.pronunciations).toBeUndefined();

    await inBusiness(businessId, (tx) => replacePronunciationsInTransaction(tx, { businessId, pronunciations: [{ word: "Nguyen", sayAs: "win" }] }));
    await refreshBusinessSnapshot({ db: admin!.db }, { businessId });
    const snapshot = (await loadLatestBusinessSnapshot({ db: admin!.db }, { businessId }))!;
    expect(snapshot.schemaVersion).toBe(SNAPSHOT_SCHEMA_VERSION);
    expect(snapshot.pronunciations).toEqual([{ word: "Nguyen", sayAs: "win" }]);
    expect(snapshotForAgent(snapshot, snapshot.agents?.[0]?.id)?.pronunciations).toEqual([{ word: "Nguyen", sayAs: "win" }]);
  });

  it("reads and replaces the list through /v1/business", async () => {
    const caller = { businessId, apiKeyId: randomUUID() };
    const context = { db: worker!.db };
    expect((await getBusinessForApi(context, caller)).pronunciations).toEqual([]);
    const updated = await updateBusinessForApi(context, caller, { pronunciations: [{ word: "Nguyen", say_as: "win" }] });
    expect(apiBusinessSchema.parse(updated).pronunciations).toEqual([{ word: "Nguyen", say_as: "win" }]);
    const refused = await updateBusinessForApi(context, caller, { pronunciations: [{ word: "Kyiv", say_as: "KEE-iv" }, { word: "kyiv", say_as: "x" }] }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PublicApiError);
    expect(refused).toMatchObject({ status: 400, details: [{ path: "pronunciations.1.word", message: "That word is already on the list." }] });
    expect((await getBusinessForApi(context, caller)).pronunciations).toEqual([{ word: "Nguyen", say_as: "win" }]);
    expect((await updateBusinessForApi(context, caller, { pronunciations: [] })).pronunciations).toEqual([]);
  });

  it("refuses a stored value that isn't a list", async () => {
    await expect(admin!.db.update(businesses).set({ pronunciations: sql`'{}'::jsonb` as never }).where(eq(businesses.id, businessId))).rejects.toThrow();
  });
});
