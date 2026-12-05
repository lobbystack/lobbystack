import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { businessMemberships, businesses, createDatabaseClient, defaultAgentIdOf, numberWaitlist, outboxMessages, partners, phoneNumbers, users, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { joinNumberWaitlist } from "./numberTrials";
import { queueNumberWaitlistEmails } from "./numberWaitlist";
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

// A deployment that sells numbers in France through registration, and one that doesn't yet.
// A country opens only once the carrier that sells its numbers has credentials.
const twilio = { TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000", TWILIO_AUTH_TOKEN: "integration-test-token" };
const franceOpen = { ...twilio, NUMBER_REGISTRATION_COUNTRIES: "FR" } as NodeJS.ProcessEnv;
const franceClosed = {} as NodeJS.ProcessEnv;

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

/** An owner of a direct cloud business in Paris who joined the French waitlist from the number step. */
async function waitlistedOwner(tx: DatabaseTransaction, input: { locale?: string; countryCode?: string } = {}) {
  const userId = randomUUID();
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Camille Durand", preferredLocale: input.locale ?? "fr" });
  await tx.execute(sql`set local role lobbystack_app`);
  const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Cabinet Durand", timezone: "Europe/Paris", businessType: "test" });
  await tx.execute(sql`reset role`);
  await as(tx, "lobbystack_app", (db) => joinNumberWaitlist({ db }, { userId, businessId, countryCode: input.countryCode ?? "FR" }));
  return { userId, businessId };
}

const sweep = (tx: DatabaseTransaction, businessId: string, env: NodeJS.ProcessEnv = franceOpen) => as(tx, "lobbystack_worker", (db) => queueNumberWaitlistEmails({ db }, { businessId, env }));

async function waitlistEmails(tx: DatabaseTransaction, businessId: string) {
  return (await tx.select({ topic: outboxMessages.topic, payload: outboxMessages.payload, dedupeKey: outboxMessages.dedupeKey }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.aggregateType, "number_waitlist"))));
}

async function notifiedAt(tx: DatabaseTransaction, businessId: string) {
  return (await tx.select({ notifiedAt: numberWaitlist.notifiedAt }).from(numberWaitlist).where(eq(numberWaitlist.businessId, businessId)))[0]?.notifiedAt ?? null;
}

describe.skipIf(!testUrl)("number waitlist emails against dedicated PostgreSQL roles", () => {
  it("emails the owner once, in their language, when their country opens", async () => {
    await rollbackTest(async (tx) => {
      const { userId, businessId } = await waitlistedOwner(tx);
      await expect(sweep(tx, businessId)).resolves.toBe(1);
      const emails = await waitlistEmails(tx, businessId);
      expect(emails).toEqual([{
        topic: "email.send",
        dedupeKey: expect.stringMatching(/^number-waitlist:.+:email$/),
        payload: expect.objectContaining({
          template: "number_waitlist",
          to: `${userId}@example.invalid`,
          variables: { locale: "fr", firstName: "Camille", countryCode: "FR", url: expect.stringMatching(/\/agents\/primary\/channels\/phone$/) },
          brand: { kind: "host" },
        }),
      }]);
      expect(await notifiedAt(tx, businessId)).toBeInstanceOf(Date);
      // The next hourly sweep sends nothing more.
      await expect(sweep(tx, businessId)).resolves.toBe(0);
      expect(await waitlistEmails(tx, businessId)).toHaveLength(1);
    });
  });

  it("writes in Spanish or Serbian for an owner who reads it", async () => {
    await rollbackTest(async (tx) => {
      for (const locale of ["es", "sr"]) {
        const { businessId } = await waitlistedOwner(tx, { locale });
        await sweep(tx, businessId);
        expect((await waitlistEmails(tx, businessId))[0]?.payload).toMatchObject({ variables: { locale } });
      }
    });
  });

  it("waits until the deployment opens the country, then emails", async () => {
    await rollbackTest(async (tx) => {
      const { businessId } = await waitlistedOwner(tx);
      await expect(sweep(tx, businessId, franceClosed)).resolves.toBe(0);
      expect(await notifiedAt(tx, businessId)).toBeNull();
      await expect(sweep(tx, businessId, franceOpen)).resolves.toBe(1);
    });
  });

  it("waits while the country's carrier has no credentials, as Spain and Italy on Telnyx do", async () => {
    await rollbackTest(async (tx) => {
      const { businessId } = await waitlistedOwner(tx);
      await expect(sweep(tx, businessId, { ...franceOpen, TELEPHONY_NUMBERS: "FR:telnyx,*:twilio" } as NodeJS.ProcessEnv)).resolves.toBe(0);
      expect(await notifiedAt(tx, businessId)).toBeNull();
    });
  });

  it("never emails about a blocked country", async () => {
    await rollbackTest(async (tx) => {
      const { businessId } = await waitlistedOwner(tx, { countryCode: "IN" });
      await tx.update(businesses).set({ numberCountry: null }).where(eq(businesses.id, businessId));
      await expect(sweep(tx, businessId, { ...twilio, NUMBER_REGISTRATION_COUNTRIES: "FR,IN" } as NodeJS.ProcessEnv)).resolves.toBe(0);
      expect(await notifiedAt(tx, businessId)).toBeNull();
    });
  });

  it("skips a partner's business", async () => {
    await rollbackTest(async (tx) => {
      const { businessId } = await waitlistedOwner(tx);
      const partnerId = randomUUID();
      await tx.insert(partners).values({ id: partnerId, name: "Acme Reception", slug: `acme-${partnerId.slice(0, 8)}` });
      // A partner's business can't join the waitlist today, but an entry from before that check can remain.
      // A direct business never moves under a partner, so pause the trigger that stops it to build that entry.
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.update(businesses).set({ partnerId }).where(eq(businesses.id, businessId));
      await tx.execute(sql`set local session_replication_role = origin`);
      await expect(sweep(tx, businessId)).resolves.toBe(0);
      expect(await waitlistEmails(tx, businessId)).toEqual([]);
    });
  });

  it("skips a business that already has a number", async () => {
    await rollbackTest(async (tx) => {
      const { businessId } = await waitlistedOwner(tx);
      await tx.insert(phoneNumbers).values({ businessId, agentId: defaultAgentIdOf(businessId), e164: "+33912345678", providerPhoneId: `PN${randomUUID().replaceAll("-", "")}` });
      await expect(sweep(tx, businessId)).resolves.toBe(0);
      expect(await notifiedAt(tx, businessId)).toBeNull();
    });
  });

  it("skips a person who was deleted or left the business", async () => {
    await rollbackTest(async (tx) => {
      const deleted = await waitlistedOwner(tx);
      await tx.delete(users).where(eq(users.id, deleted.userId));
      await expect(sweep(tx, deleted.businessId)).resolves.toBe(0);
      expect(await waitlistEmails(tx, deleted.businessId)).toEqual([]);

      const left = await waitlistedOwner(tx);
      await tx.update(businessMemberships).set({ status: "removed" }).where(and(eq(businessMemberships.businessId, left.businessId), eq(businessMemberships.userId, left.userId)));
      await expect(sweep(tx, left.businessId)).resolves.toBe(0);
      expect(await waitlistEmails(tx, left.businessId)).toEqual([]);
    });
  });

  it("skips a deleted business", async () => {
    await rollbackTest(async (tx) => {
      const { businessId } = await waitlistedOwner(tx);
      await tx.delete(businesses).where(eq(businesses.id, businessId));
      await expect(sweep(tx, businessId)).resolves.toBe(0);
    });
  });

  it("skips an owner who unsubscribed from marketing emails, until they subscribe again", async () => {
    await rollbackTest(async (tx) => {
      const { userId, businessId } = await waitlistedOwner(tx);
      await tx.update(users).set({ marketingEmailsUnsubscribedAt: new Date() }).where(eq(users.id, userId));
      await expect(sweep(tx, businessId)).resolves.toBe(0);
      expect(await notifiedAt(tx, businessId)).toBeNull();
      await tx.update(users).set({ marketingEmailsUnsubscribedAt: null }).where(eq(users.id, userId));
      await expect(sweep(tx, businessId)).resolves.toBe(1);
    });
  });

  it("skips a self-hosted business, and a workspace locked to another country", async () => {
    await rollbackTest(async (tx) => {
      const selfHosted = await waitlistedOwner(tx);
      await tx.update(businesses).set({ deploymentMode: "self_hosted_standard" }).where(eq(businesses.id, selfHosted.businessId));
      await expect(sweep(tx, selfHosted.businessId)).resolves.toBe(0);

      const locked = await waitlistedOwner(tx);
      await tx.update(businesses).set({ numberCountry: "DE" }).where(eq(businesses.id, locked.businessId));
      await expect(sweep(tx, locked.businessId, { ...twilio, NUMBER_REGISTRATION_COUNTRIES: "FR,DE" } as NodeJS.ProcessEnv)).resolves.toBe(0);
      expect(await notifiedAt(tx, locked.businessId)).toBeNull();
    });
  });
});
