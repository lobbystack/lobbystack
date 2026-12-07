import { beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ resolve: vi.fn(), read: vi.fn(), skip: vi.fn() }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));
vi.mock("@/lib/stripe-connect", () => ({ withStripeConnect: (domain: object) => ({ ...domain, stripeConnect: "stripe" }) }));
vi.mock("@lobbystack/domain", () => ({ resolvePartnerActor: fixture.resolve, getPartnerSetupGuide: fixture.read, setPartnerSetupStepsSkipped: fixture.skip }));

import { resetFakeOperator } from "@/lib/operator-request.fake";
import { GET, PATCH } from "./route";

const partnerId = "5b1f6c43-34a5-4a8e-9a43-6c1f8d5f1c11";
const otherPartnerId = "0d6f9c1e-2b7a-4c55-8f0e-3a9b1d2c4e5f";
const actor = { kind: "member", partnerId, userId: "user", role: "owner" };
const guide = { steps: [{ id: "brand", status: "needs setup" }], skippedSteps: [], ownerJoined: false };

function patch(body: unknown, query = `?partnerId=${partnerId}`): Promise<Response> {
  return PATCH(new Request(`http://localhost:3000/api/partner/setup${query}`, { method: "PATCH", body: JSON.stringify(body) }));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeOperator();
  fixture.resolve.mockResolvedValue(actor);
  fixture.read.mockResolvedValue(guide);
  fixture.skip.mockResolvedValue({ ...guide, skippedSteps: ["brand"] });
});

it("reads the guide as the signed-in person, with Stripe Connect in reach", async () => {
  const response = await GET(new Request(`http://localhost:3000/api/partner/setup?partnerId=${partnerId}`));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(guide);
  expect(fixture.resolve).toHaveBeenCalledWith(expect.anything(), { userId: "user", partnerId });
  expect(fixture.read).toHaveBeenCalledWith(expect.objectContaining({ stripeConnect: "stripe" }), actor);
});

it("passes the steps and the choice to the partner operation, which checks them", async () => {
  const response = await patch({ stepIds: ["payments", "package"], skipped: true });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ...guide, skippedSteps: ["brand"] });
  expect(fixture.skip).toHaveBeenCalledWith(expect.objectContaining({ stripeConnect: "stripe" }), actor, { stepIds: ["payments", "package"], skipped: true });
});

it("acts only on the host's partner on a partner's host, and passes the domain's refusals through", async () => {
  const headers = { "x-lobbystack-brand": `partner:${otherPartnerId}`, "x-lobbystack-brand-origin": "https://other.portal.example.test" };
  expect((await GET(new Request(`http://localhost:3000/api/partner/setup?partnerId=${partnerId}`, { headers }))).status).toBe(404);
  expect(fixture.resolve).not.toHaveBeenCalled();
  expect((await patch({ stepIds: ["brand"], skipped: true }, "")).status).toBe(400);
  fixture.skip.mockRejectedValueOnce(Object.assign(new Error("Only owners and admins can change the partner's setup guide."), { status: 403, code: "forbidden" }));
  const refused = await patch({ stepIds: ["brand"], skipped: true });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "forbidden" });
});
