import { expect, test, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { knowledgeDocuments, websiteIngestionJobs } from "@lobbystack/db";
import onboarding from "../../public/locales/en/onboarding.json" with { type: "json" };

import { migrator, removeFixtures, signUp, type Migrator } from "../fixtures/full-stack";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// Firecrawl holds the crawl open and reports its page counts. The reading
// page names the site, then counts the pages as they come in, all before the
// crawl finishes.

const prefix = "website-read-progress";
let database: Migrator;
let thirdParties: ThirdParties;

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

test("the onboarding counter climbs while the website is still being read", async ({ page }, testInfo: TestInfo) => {
  test.setTimeout(120_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const { email } = await signUp(page, testInfo, prefix);
    emails.push(email);
    await page.getByLabel(onboarding.businessName.label).fill(`Read progress ${randomUUID().slice(0, 6)}`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
    await page.getByRole("button", { name: onboarding.businessName.continue }).click();
    const { businessId } = await (await created).json() as { businessId: string };
    businessIds.push(businessId);

    thirdParties.firecrawl.running = { completed: 0, total: 3 };
    await expect(page).toHaveURL("/onboarding/website");
    await page.getByLabel(onboarding.website.label).fill("example.com");
    await page.getByRole("button", { name: onboarding.website.continue }).click();
    await expect(page).toHaveURL(/\/onboarding\/reading\?documentId=/);

    const ingestion = async () => (await database.db.select({ status: websiteIngestionJobs.status, importedCount: websiteIngestionJobs.importedCount, expectedCount: websiteIngestionJobs.expectedCount }).from(websiteIngestionJobs).where(eq(websiteIngestionJobs.businessId, businessId)))[0];
    await expect.poll(ingestion, { timeout: 60_000, intervals: [500] }).toEqual({ status: "crawling", importedCount: 0, expectedCount: 3 });
    await expect(page.getByText(onboarding.reading.starting.replace("{{host}}", "example.com"), { exact: true })).toBeVisible();

    thirdParties.firecrawl.running = { completed: 2, total: 3 };
    await expect(page.getByText(onboarding.reading.status_other.replace("{{host}}", "example.com").replace("{{count}}", "2"), { exact: true })).toBeVisible({ timeout: 30_000 });
    // Still reading: the counter moved before the crawl finished.
    expect(await ingestion()).toEqual({ status: "crawling", importedCount: 2, expectedCount: 3 });

    thirdParties.firecrawl.running = undefined;
    const document = async () => (await database.db.select({ status: knowledgeDocuments.status }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, businessId), eq(knowledgeDocuments.sourceType, "website"))))[0]?.status;
    await expect.poll(document, { timeout: 60_000, intervals: [1_000] }).toBe("indexed");
  } finally {
    thirdParties.firecrawl.running = undefined;
    await removeFixtures(database, { emails, businessIds });
  }
});
