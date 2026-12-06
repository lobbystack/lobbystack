import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { businesses, createDatabaseClient, knowledgeChunks, knowledgeDocuments, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { countKnowledgeTokens } from "../knowledgeRanking";
import { loadBusinessProfileInput, PROFILE_DOCS_PAGE_TOKENS, PROFILE_PRICING_PAGE_TOKENS, PROFILE_SOURCE_TOKENS } from "./businessProfile";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Business profile integration tests require a dedicated local test database.");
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

// About 600 tokens of a setup guide.
const GUIDE_PART = Array.from({ length: 24 }, () => "Install Docker, copy the example environment file, set the database and Redis URLs, run the migrations, then start the admin and the worker.").join("\n");

describe.skipIf(!client)("loadBusinessProfileInput", () => {
  it("reads a software company's pricing, top pages and one page of each section before its docs, with no page crowding out the rest", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "LobbyStack", timezone: "UTC", businessType: "test", telemetryEnabled: false });
      // In the order an import of the site and its docs could index them: the long docs first.
      const pages: Array<{ url: string; title: string; parts: string[] }> = [
        { url: "https://docs.lobbystack.test/self-hosting/install", title: "Install", parts: Array.from({ length: 20 }, () => GUIDE_PART) },
        { url: "https://docs.lobbystack.test/", title: "Introduction", parts: ["LobbyStack answers calls and chats for small businesses."] },
        ...Array.from({ length: 12 }, (_, index) => ({ url: `https://docs.lobbystack.test/api-reference/calls/operation-${index}`, title: `Operation ${index}`, parts: ['{"method":"GET","path":"/v1/calls"}'] })),
        { url: "https://lobbystack.test/pricing/self-hosted", title: "Self-hosted pricing", parts: Array.from({ length: 12 }, () => GUIDE_PART) },
        { url: "https://lobbystack.test/pricing", title: "Pricing", parts: ["Starter costs $49 a month, or $470 a year billed annually.", "Pro costs $149 a month, or $1,430 a year billed annually."] },
        { url: "https://lobbystack.test/", title: "AI receptionist for small businesses", parts: ["LobbyStack answers your phone and website chat, books appointments and takes messages."] },
        { url: "https://lobbystack.test/features/calendars", title: "Calendars", parts: ["Books into Google Calendar, Outlook, Cal.com and Calendly."] },
        { url: "https://lobbystack.test/features/voices-and-languages", title: "Voices and languages", parts: ["Answers in 15 languages, including French, Spanish and Serbian."] },
        { url: "https://lobbystack.test/features/phone-numbers", title: "Phone numbers", parts: ["Local and toll-free numbers in the United States and Canada."] },
        { url: "https://lobbystack.test/white-label", title: "White label", parts: ["Agencies resell LobbyStack under their own brand and domain."] },
        { url: "https://lobbystack.test/about", title: "About", parts: ["A small team in Montreal."] },
      ];
      const ids = await tx.insert(knowledgeDocuments).values(pages.map((page, index) => ({ businessId, sourceType: "website", title: page.title, sourceUrl: page.url, status: "indexed", createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)) }))).returning({ id: knowledgeDocuments.id });
      await tx.insert(knowledgeChunks).values(pages.flatMap((page, index) => page.parts.map((content, sequence) => ({ businessId, documentId: ids[index]!.id, sequence, content, contentHash: `${index}:${sequence}` }))));
      await tx.execute(sql`set local role lobbystack_worker`);

      const input = await loadBusinessProfileInput({ db: tx as unknown as Database }, { businessId });
      const titles = input!.sources.map((source) => source.title);
      // Top pages, one deeper page per section, the docs, then each section's other deeper pages.
      expect(titles).toEqual(["Pricing", "White label", "AI receptionist for small businesses", "About", "Self-hosted pricing", "Calendars", "Introduction", "Install", "Voices and languages", "Phone numbers"]);
      const cost = (title: string) => {
        const source = input!.sources.find((entry) => entry.title === title)!;
        return countKnowledgeTokens(`${source.title}\n${source.text}\n`);
      };
      // Each long page stops at its cap, so every page after it still fits.
      expect(cost("Self-hosted pricing")).toBeLessThanOrEqual(PROFILE_PRICING_PAGE_TOKENS + 10);
      expect(cost("Install")).toBeLessThanOrEqual(PROFILE_DOCS_PAGE_TOKENS + 10);
      expect(input!.sources.find((source) => source.title === "Pricing")!.text).toBe("Starter costs $49 a month, or $470 a year billed annually.\nPro costs $149 a month, or $1,430 a year billed annually.");
      expect(input!.sources.reduce((sum, source) => sum + countKnowledgeTokens(`${source.title}\n${source.text}\n`), 0)).toBeLessThanOrEqual(PROFILE_SOURCE_TOKENS + 20);
    });
  });
});
