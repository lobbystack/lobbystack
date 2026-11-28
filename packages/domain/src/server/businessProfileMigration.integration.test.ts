import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { businesses, createDatabaseClient, knowledgeSnippets, withBusinessTransaction, type Database, type DatabaseTransaction } from "@lobbystack/db";
import { BUSINESS_SUMMARY_ENTRY_TITLES } from "@lobbystack/shared";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Business profile migration tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });

const migration = readFileSync(new URL("../../../db/migrations/0220_business_profile.sql", import.meta.url), "utf8");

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

describe("migration 0220", () => {
  it("writes the same entry titles as the code", () => {
    for (const title of Object.values(BUSINESS_SUMMARY_ENTRY_TITLES)) expect(migration).toContain(`'${title.replace(/'/g, "''")}'`);
  });
});

describe.skipIf(!client)("migration 0220 against PostgreSQL", () => {
  it("keeps a summary a person wrote as a shared text entry, and has every profile written again", async () => {
    await rollbackTest(async (tx) => {
      const [written, generated, placeholder] = [randomUUID(), randomUUID(), randomUUID()];
      await tx.insert(businesses).values([
        { id: written, slug: written, name: "Clinique Érable", timezone: "UTC", businessType: "test", defaultLocale: "fr", summary: "  Une clinique familiale à Montréal. Un examen coûte 80 $.  ", summarySource: "operator", summaryFingerprint: "f1", summaryRegenerateStatus: "completed" },
        { id: generated, slug: generated, name: "Harbor Dental", timezone: "UTC", businessType: "test", summary: "A dental clinic.", summarySource: "generated", summaryFingerprint: "f2" },
        { id: placeholder, slug: placeholder, name: "New Shop", timezone: "UTC", businessType: "test", summary: "New Shop uses LobbyStack to answer calls.", summarySource: "placeholder" },
      ]);

      await tx.execute(sql.raw(migration));

      const state = async (id: string) => (await tx.select({ summary: businesses.summary, summarySource: businesses.summarySource, summaryFingerprint: businesses.summaryFingerprint, summaryRegenerateStatus: businesses.summaryRegenerateStatus }).from(businesses).where(eq(businesses.id, id)))[0];
      expect(await state(written)).toEqual({ summary: "  Une clinique familiale à Montréal. Un examen coûte 80 $.  ", summarySource: "generated", summaryFingerprint: null, summaryRegenerateStatus: null });
      expect(await state(generated)).toMatchObject({ summarySource: "generated", summaryFingerprint: null });
      expect(await state(placeholder)).toMatchObject({ summarySource: "placeholder" });

      // The business's worker reads the entry under its own RLS context, and every agent uses it.
      await tx.execute(sql`set local role lobbystack_worker`);
      const entries = await withBusinessTransaction(tx as unknown as Database, { businessId: written, actorType: "worker" }, async (scoped) => await scoped.select({ businessId: knowledgeSnippets.businessId, title: knowledgeSnippets.title, content: knowledgeSnippets.content, active: knowledgeSnippets.active, agentId: knowledgeSnippets.agentId }).from(knowledgeSnippets));
      expect(entries).toEqual([{ businessId: written, title: "Résumé de l'entreprise", content: "Une clinique familiale à Montréal. Un examen coûte 80 $.", active: true, agentId: null }]);
      for (const other of [generated, placeholder]) {
        expect(await withBusinessTransaction(tx as unknown as Database, { businessId: other, actorType: "worker" }, async (scoped) => await scoped.select({ id: knowledgeSnippets.id }).from(knowledgeSnippets))).toEqual([]);
      }

      // Run again, as a retried deploy would: nothing more is copied.
      await tx.execute(sql`reset role`);
      await tx.execute(sql.raw(migration));
      expect(await tx.select({ id: knowledgeSnippets.id }).from(knowledgeSnippets).where(eq(knowledgeSnippets.businessId, written))).toHaveLength(1);
    });
  });
});
