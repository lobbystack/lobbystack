import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ recordProductEvent: vi.fn() }));

vi.mock("./productEvents", () => ({ recordProductEvent: mocks.recordProductEvent, recordProductEventBestEffort: mocks.recordProductEvent }));

import { countKnowledgeTokens } from "../knowledgeRanking";
import { recordBusinessProfileGenerated } from "./businessProfile";

const context = { db: {} as never };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordProductEvent.mockResolvedValue("event_1");
});

// The worker calls this once it saved a profile (handlers.businessProfile.test.ts).
describe("business profile telemetry", () => {
  it("records knowledge.profile_generated with the profile's length and source count, never its text", async () => {
    const profile = "Maple Family Clinic is a family practice in Toronto.\nA checkup costs $80.";
    await recordBusinessProfileGenerated(context, { businessId: "biz_1", profile, sourceCount: 4 });
    expect(mocks.recordProductEvent).toHaveBeenCalledWith(context, {
      name: "knowledge.profile_generated",
      businessId: "biz_1",
      distinctId: "system:business:biz_1",
      actorType: "worker",
      properties: { characters: profile.length, tokens: countKnowledgeTokens(profile), sourceCount: 4 },
    });
    expect(JSON.stringify(mocks.recordProductEvent.mock.calls[0])).not.toContain("Toronto");
  });
});
