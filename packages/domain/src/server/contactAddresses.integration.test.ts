import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { apiKeys, auditLogs, businesses, businessMemberships, contactAddresses, contacts, createDatabaseClient, users, withBusinessTransaction, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { deleteContact, getContactDetail, updateContactDetails } from "./contacts";
import { generateApiKey } from "./publicApi/apiKeys";
import { createContactForApi, getContactForApi, listContactsForApi, updateContactForApi, type ApiKeyCaller } from "./publicApi/operations";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Contact address integration tests require a dedicated local test database.");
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

/** A business with an admin and a contact, and another business with its own admin. The dashboard runs as the app role under RLS. */
async function seed(tx: DatabaseTransaction) {
  await tx.execute(sql`reset role`);
  const businessId = randomUUID();
  const otherBusinessId = randomUUID();
  const adminId = randomUUID();
  const otherAdminId = randomUUID();
  for (const [id, userId] of [[businessId, adminId], [otherBusinessId, otherAdminId]] as const) {
    await tx.insert(businesses).values({ id, slug: id, name: "Javor", timezone: "UTC", businessType: "test", telemetryEnabled: false });
    await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid` });
    await tx.insert(businessMemberships).values({ businessId: id, userId, role: "business_admin" });
  }
  const [contact] = await tx.insert(contacts).values({ businessId, name: "Milan", phone: "+14165550100" }).returning({ id: contacts.id });
  const generated = generateApiKey();
  const [key] = await tx.insert(apiKeys).values({ businessId, name: "Addresses", prefix: generated.prefix, keyHash: generated.keyHash, scopes: ["contacts:read", "contacts:write"], createdByUserId: adminId }).returning({ id: apiKeys.id });
  const db = tx as unknown as Database;
  const asApp = async () => { await tx.execute(sql`set local role lobbystack_app`); };
  const asOwner = async () => { await tx.execute(sql`reset role`); };
  // The admin serves /api/v1 as the worker role.
  const asWorker = async () => { await tx.execute(sql`set local role lobbystack_worker`); };
  return { tx, db, businessId, otherBusinessId, adminId, otherAdminId, contactId: contact!.id, caller: { businessId, apiKeyId: key!.id } satisfies ApiKeyCaller, asApp, asOwner, asWorker };
}

const toronto = { lines: ["12 King St W", "Suite 400"], city: "Toronto", region: "ON", postalCode: "M5H 1A1", country: "CA" };

describe.skipIf(!client)("contact addresses", () => {
  it("lets an admin add, replace and remove a contact's address from the dashboard", async () => {
    await rollbackTest(async (tx) => {
      const s = await seed(tx);
      const edit = async (address: Parameters<typeof updateContactDetails>[1]["address"]) => {
        await s.asApp();
        return await updateContactDetails({ db: s.db }, { userId: s.adminId, businessId: s.businessId, contactId: s.contactId, address });
      };
      const detail = async () => {
        await s.asApp();
        return (await getContactDetail({ db: s.db }, { userId: s.adminId, businessId: s.businessId, contactId: s.contactId })).address;
      };

      expect(await detail()).toBeNull();
      expect((await edit({ lines: [" 12 King St W ", "", "Suite 400"], city: "Toronto ", region: "ON", postalCode: "M5H 1A1", country: "ca" }))?.address).toEqual(toronto);
      expect(await detail()).toEqual(toronto);

      await edit({ lines: [], city: "Montréal", region: null, postalCode: null, country: "CA" });
      expect(await detail()).toEqual({ lines: [], city: "Montréal", region: null, postalCode: null, country: "CA" });

      // Saving the same address again writes nothing.
      await edit({ lines: [], city: "Montréal", region: null, postalCode: null, country: "CA" });
      // An address with every field empty is removed.
      await edit({ lines: [" "], city: "", region: null, postalCode: null, country: null });
      expect(await detail()).toBeNull();

      await s.asOwner();
      expect(await tx.select().from(contactAddresses).where(eq(contactAddresses.contactId, s.contactId))).toEqual([]);
      const audits = await tx.select({ payload: auditLogs.payload }).from(auditLogs).where(and(eq(auditLogs.businessId, s.businessId), eq(auditLogs.eventType, "contact.updated")));
      expect(audits.map((row) => row.payload)).toEqual([{ fields: ["address"] }, { fields: ["address"] }, { fields: ["address"] }]);
    });
  });

  it("refuses a country that isn't an ISO code", async () => {
    await rollbackTest(async (tx) => {
      const s = await seed(tx);
      await s.asApp();
      await expect(updateContactDetails({ db: s.db }, { userId: s.adminId, businessId: s.businessId, contactId: s.contactId, address: { lines: [], city: null, region: null, postalCode: null, country: "XX" } })).rejects.toMatchObject({ status: 400 });
    });
  });

  it("keeps a business's addresses away from other businesses", async () => {
    await rollbackTest(async (tx) => {
      const s = await seed(tx);
      await s.asApp();
      await updateContactDetails({ db: s.db }, { userId: s.adminId, businessId: s.businessId, contactId: s.contactId, address: toronto });

      const asOther = { userId: s.otherAdminId, businessId: s.otherBusinessId, actorType: "operator" as const };
      expect(await withBusinessTransaction(s.db, asOther, async (inner) => await inner.select().from(contactAddresses))).toEqual([]);
      // Reading as the other business's admin with the first business's id fails the membership check.
      expect(await withBusinessTransaction(s.db, { ...asOther, businessId: s.businessId }, async (inner) => await inner.select().from(contactAddresses))).toEqual([]);
      await expect(withBusinessTransaction(s.db, asOther, async (inner) => await inner.insert(contactAddresses).values({ businessId: s.businessId, contactId: s.contactId, isPrimary: false, city: "Elsewhere" }))).rejects.toThrow();
      await expect(updateContactDetails({ db: s.db }, { userId: s.otherAdminId, businessId: s.otherBusinessId, contactId: s.contactId, address: null })).resolves.toBeNull();

      await s.asOwner();
      expect((await tx.select({ city: contactAddresses.city }).from(contactAddresses).where(eq(contactAddresses.contactId, s.contactId)))).toEqual([{ city: "Toronto" }]);
    });
  });

  it("allows one primary address per contact", async () => {
    await rollbackTest(async (tx) => {
      const s = await seed(tx);
      await tx.insert(contactAddresses).values({ businessId: s.businessId, contactId: s.contactId, city: "Toronto" });
      await expect(tx.transaction(async (savepoint) => { await savepoint.insert(contactAddresses).values({ businessId: s.businessId, contactId: s.contactId, city: "Ottawa" }); })).rejects.toThrow();
      // Labelled addresses that aren't primary leave room for several later.
      await tx.insert(contactAddresses).values({ businessId: s.businessId, contactId: s.contactId, isPrimary: false, label: "billing", city: "Ottawa" });
      await s.asApp();
      const detail = await getContactDetail({ db: s.db }, { userId: s.adminId, businessId: s.businessId, contactId: s.contactId });
      expect(detail.address?.city).toBe("Toronto");
    });
  });

  it("sets, returns and clears the address through the v1 API", async () => {
    await rollbackTest(async (tx) => {
      const s = await seed(tx);
      await s.asWorker();
      const created = await createContactForApi({ db: s.db }, s.caller, { email: "ana@example.com", address: { lines: ["5 Rue de Rivoli"], city: "Paris", postal_code: "75001", country: "FR" } });
      const paris = { lines: ["5 Rue de Rivoli"], city: "Paris", region: null, postal_code: "75001", country: "FR" };
      expect(created.address).toEqual(paris);
      expect((await getContactForApi({ db: s.db }, s.caller, created.id)).address).toEqual(paris);
      expect((await listContactsForApi({ db: s.db }, s.caller, { email: "ana@example.com" })).data.map((contact) => contact.address)).toEqual([paris]);

      const moved = await updateContactForApi({ db: s.db }, s.caller, created.id, { address: { city: "Lyon", country: "FR" } });
      expect(moved.address).toEqual({ lines: [], city: "Lyon", region: null, postal_code: null, country: "FR" });
      expect((await updateContactForApi({ db: s.db }, s.caller, created.id, { address: null })).address).toBeNull();
      expect((await getContactForApi({ db: s.db }, s.caller, s.contactId)).address).toBeNull();
    });
  });

  it("goes with its contact when the contact is deleted", async () => {
    await rollbackTest(async (tx) => {
      const s = await seed(tx);
      await s.asApp();
      await updateContactDetails({ db: s.db }, { userId: s.adminId, businessId: s.businessId, contactId: s.contactId, address: toronto });
      expect(await deleteContact({ db: s.db }, { userId: s.adminId, businessId: s.businessId, contactId: s.contactId })).toBe(true);
      await s.asOwner();
      expect(await tx.select().from(contactAddresses).where(eq(contactAddresses.contactId, s.contactId))).toEqual([]);
    });
  });
});
