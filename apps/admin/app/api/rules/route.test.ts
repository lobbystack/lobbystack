import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));
vi.mock("@lobbystack/domain", () => ({ createAgentRule: fixture.create }));

import { fakeOperator, resetFakeOperator } from "@/lib/operator-request.fake";
import { POST } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeOperator();
  Object.assign(fakeOperator, { userId: "user_1", businessId: "business_1" });
});

describe("rules API", () => {
  it("answers 404 for an agent the business doesn't have", async () => {
    fixture.create.mockRejectedValue(Object.assign(new Error("Agent not found."), { status: 404, code: "agent_not_found" }));
    const agentId = "00000000-0000-4000-8000-000000000000";
    const response = await POST(new Request("http://localhost:3000/api/rules?businessId=business_1", { method: "POST", body: JSON.stringify({ agentId, title: "Hours", content: "We close at five." }) }));
    expect(response.status).toBe(404);
    expect(fixture.create).toHaveBeenCalledWith({ db: "app" }, { userId: "user_1", businessId: "business_1", agentId, title: "Hours", content: "We close at five." });
  });
});
