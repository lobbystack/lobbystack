import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));
vi.mock("@lobbystack/domain", () => ({ deleteKnowledgeDocument: fixture.remove }));

import { fakeOperator, resetFakeOperator } from "@/lib/operator-request.fake";
import { DELETE } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeOperator();
  Object.assign(fakeOperator, { userId: "user_1", businessId: "business_1" });
});

describe("knowledge document delete API", () => {
  it("answers 404 for a document the business doesn't have", async () => {
    fixture.remove.mockRejectedValue(Object.assign(new Error("Knowledge document not found."), { status: 404 }));
    const response = await DELETE(new Request("http://localhost:3000/api/knowledge/other_business_document?businessId=business_1", { method: "DELETE" }), { params: Promise.resolve({ documentId: "other_business_document" }) });
    expect(response.status).toBe(404);
    expect(fixture.remove).toHaveBeenCalledWith({ db: "app" }, { userId: "user_1", businessId: "business_1", documentId: "other_business_document" });
  });
});
