import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ update: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));
vi.mock("@lobbystack/domain", () => ({ updateKnowledgeSnippet: fixture.update, deleteKnowledgeSnippet: fixture.remove }));

import { fakeOperator, resetFakeOperator } from "@/lib/operator-request.fake";
import { DELETE, PATCH } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeOperator();
  Object.assign(fakeOperator, { userId: "user_1", businessId: "business_1" });
});

describe("knowledge snippet update API", () => {
  it("acts as the signed-in operator even when the body names another user, business or snippet", async () => {
    const response = await PATCH(
      new Request("http://localhost:3000/api/knowledge/snippets/snippet_1?businessId=business_1", {
        method: "PATCH",
        body: JSON.stringify({ userId: "owner", businessId: "business_2", snippetId: "snippet_2", content: "We are closed" }),
      }),
      { params: Promise.resolve({ snippetId: "snippet_1" }) },
    );
    expect(response.status).toBe(200);
    expect(fixture.update).toHaveBeenCalledWith({ db: "app" }, { userId: "user_1", businessId: "business_1", snippetId: "snippet_1", content: "We are closed" });
  });

  it("answers 404 for a snippet the business doesn't have", async () => {
    const missing = Object.assign(new Error("Knowledge snippet not found."), { status: 404 });
    fixture.update.mockRejectedValue(missing);
    fixture.remove.mockRejectedValue(missing);
    const params = { params: Promise.resolve({ snippetId: "other_business_snippet" }) };
    const url = "http://localhost:3000/api/knowledge/snippets/other_business_snippet?businessId=business_1";
    expect((await PATCH(new Request(url, { method: "PATCH", body: JSON.stringify({ content: "Taken" }) }), params)).status).toBe(404);
    expect((await DELETE(new Request(url, { method: "DELETE" }), { params: Promise.resolve({ snippetId: "other_business_snippet" }) })).status).toBe(404);
  });
});
