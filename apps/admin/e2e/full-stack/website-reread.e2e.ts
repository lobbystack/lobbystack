import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { migrator, removeFixtures, signUpOwner, type Migrator } from "../fixtures/full-stack";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// A website read through the API, then read again after a page left the site:
// the second read keeps the pages it read and removes the one that's gone.

const prefix = "website-reread";
let database: Migrator;
let thirdParties: ThirdParties;

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

type Source = { id: string; type: string; url: string | null; status: string };

test("reading a website again replaces its pages", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    const keyResponse = await page.request.post(`/api/api-keys?businessId=${owner.businessId}`, { headers: { origin: new URL(baseURL!).origin }, data: { name: "Website re-read e2e", scopes: ["knowledge:read", "knowledge:write"] } });
    expect(keyResponse.status(), await keyResponse.text()).toBe(201);
    const key = (await keyResponse.json() as { key: string }).key;
    const api = page.context().request;
    const call = async (method: "GET" | "POST", path: string, data?: unknown) => {
      const response = await api.fetch(`/api/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}) }, ...(data === undefined ? {} : { data }) });
      return { status: response.status(), body: await response.json() as { data?: unknown } };
    };
    // The website itself, and each page its read saved.
    const pageUrls = async () => ((await call("GET", "/knowledge/sources?limit=100")).body.data as Source[]).filter((source) => source.type !== "file").map((source) => source.url).sort();

    thirdParties.firecrawl.pages = [
      { url: "https://example.com/", title: "Harbour Plumbing", markdown: "Harbour Plumbing fixes leaks and installs water heaters." },
      { url: "https://example.com/pricing", title: "Pricing", markdown: "A leak repair costs $150. A water heater install costs $1,200." },
      { url: "https://example.com/blog/winter-pipes", title: "Winter pipes", markdown: "How to keep your pipes from freezing this winter." },
    ];
    const created = await call("POST", "/knowledge/sources", { type: "website", url: "https://example.com" });
    expect(created.status, JSON.stringify(created.body)).toBe(202);
    const sourceId = (created.body.data as Source).id;
    const status = async () => ((await call("GET", `/knowledge/sources/${sourceId}`)).body.data as Source).status;
    await expect.poll(status, { timeout: 120_000, intervals: [1_000] }).toBe("indexed");
    expect(await pageUrls()).toEqual(["https://example.com/", "https://example.com/blog/winter-pipes", "https://example.com/pricing"]);

    // The blog post left the site.
    thirdParties.firecrawl.pages = thirdParties.firecrawl.pages.slice(0, 2);
    const retried = await call("POST", `/knowledge/sources/${sourceId}/retry`);
    expect(retried.status, JSON.stringify(retried.body)).toBe(202);
    await expect.poll(async () => thirdParties.firecrawl.starts.length, { timeout: 60_000 }).toBe(2);
    await expect.poll(status, { timeout: 120_000, intervals: [1_000] }).toBe("indexed");
    await expect.poll(pageUrls, { timeout: 30_000 }).toEqual(["https://example.com/", "https://example.com/pricing"]);
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
