import { expect, test } from "@playwright/test";

import { unansweredQuestions } from "@lobbystack/db";

import { migrator, removeFixtures, signUpOwner, type Migrator } from "../fixtures/full-stack";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// An integration reads what the agent knows through the API: it searches the
// website the agent read, answers a question the agent couldn't, and finds the
// answer among the FAQs.

const prefix = "knowledge-api";
let database: Migrator;
let thirdParties: ThirdParties;

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

type Passage = { kind: "document" | "entry"; source_id: string; title: string; url: string | null; content: string };

test("searches knowledge and answers an unanswered question through the API", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    const keyResponse = await page.request.post(`/api/api-keys?businessId=${owner.businessId}`, { headers: { origin: new URL(baseURL!).origin }, data: { name: "Knowledge e2e", scopes: ["knowledge:read", "knowledge:write"] } });
    expect(keyResponse.status(), await keyResponse.text()).toBe(201);
    const key = (await keyResponse.json() as { key: string }).key;
    const api = page.context().request;
    const call = async (method: "GET" | "POST", path: string, data?: unknown) => {
      const response = await api.fetch(`/api/v1${path}`, { method, headers: { authorization: `Bearer ${key}` }, ...(data === undefined ? {} : { data }) });
      return { status: response.status(), body: await response.json() as { data?: unknown; has_more?: boolean } };
    };

    thirdParties.firecrawl.pages = [
      { url: "https://example.com/", title: "Harbour Plumbing", markdown: "Harbour Plumbing fixes leaks and installs water heaters." },
      { url: "https://example.com/pricing", title: "Pricing", markdown: "A leak repair costs $150. A water heater install costs $1,200." },
    ];
    const created = await call("POST", "/knowledge/sources", { type: "website", url: "https://example.com" });
    expect(created.status, JSON.stringify(created.body)).toBe(202);
    const sourceId = (created.body.data as { id: string }).id;
    await expect.poll(async () => ((await call("GET", `/knowledge/sources/${sourceId}`)).body.data as { status: string }).status, { timeout: 120_000, intervals: [1_000] }).toBe("indexed");

    const search = await call("POST", "/knowledge/search", { query: "How much does a water heater install cost?" });
    expect(search.status, JSON.stringify(search.body)).toBe(200);
    expect(search.body.data as Passage[]).toContainEqual(expect.objectContaining({ url: "https://example.com/pricing", content: expect.stringContaining("$1,200") }));

    // A question the agent found no answer for on a call.
    const [question] = await database.db.insert(unansweredQuestions).values({ businessId: owner.businessId, question: "Do you work on weekends?", normalizedQuestion: "do you work on weekends", lastChannel: "voice" }).returning({ id: unansweredQuestions.id });
    const questions = await call("GET", "/knowledge/questions");
    expect(questions.body.data).toEqual([expect.objectContaining({ id: question!.id, question: "Do you work on weekends?", times_asked: 1 })]);

    const answered = await call("POST", `/knowledge/questions/${question!.id}/answer`, { answer: "Yes, on Saturdays from 9 to 3." });
    expect(answered.status, JSON.stringify(answered.body)).toBe(201);
    const faq = answered.body.data as { id: string; type: string };
    expect(faq).toMatchObject({ type: "faq", title: "Do you work on weekends?", content: "Yes, on Saturdays from 9 to 3." });

    expect((await call("GET", "/knowledge?type=faq")).body.data).toContainEqual(expect.objectContaining({ id: faq.id, title: "Do you work on weekends?" }));
    expect((await call("GET", "/knowledge/questions")).body.data).toEqual([]);
    expect((await call("POST", `/knowledge/questions/${question!.id}/dismiss`)).status).toBe(409);
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
