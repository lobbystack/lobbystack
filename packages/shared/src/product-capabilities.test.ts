import { describe, expect, it } from "vitest";

import { billingPlanCatalog } from "./billing";
import {
  cloudPlanFactSheets,
  getCloudPlanFactSheet,
  isProductCapabilityRestricted,
  productCapabilityIds,
  productCapabilities,
} from "./product-capabilities";

describe("product capability metadata", () => {
  it("marks AI SMS restricted, and website chat and telephone voice available", () => {
    expect(isProductCapabilityRestricted("website_chat")).toBe(false);
    expect(isProductCapabilityRestricted("ai_sms")).toBe(true);
    expect(isProductCapabilityRestricted("alert_sms")).toBe(false);
    expect(isProductCapabilityRestricted("telephone_voice")).toBe(false);
    expect(isProductCapabilityRestricted("browser_voice_testing")).toBe(false);
  });

  it("keeps every declared capability typed and accounted for", () => {
    expect(Object.keys(productCapabilities).sort()).toEqual(
      [...productCapabilityIds].sort(),
    );
    for (const id of productCapabilityIds) {
      expect(productCapabilities[id].id).toBe(id);
    }
  });
});

describe("cloud plan fact sheets", () => {
  it("derives Free voice minutes and telephone-number facts from the billing catalog", () => {
    const free = getCloudPlanFactSheet("free_cloud");
    expect(free.voiceMinutesIncluded).toBe(
      billingPlanCatalog.free_cloud.voiceSecondsIncluded! / 60,
    );
    expect(free.voiceMinutesIncluded).toBe(30);
    expect(free.dedicatedBusinessNumbers).toBe(0);
    expect(free.browserVoiceOnly).toBe(true);
  });

  it("treats paid plans as telephone-number plans", () => {
    for (const slug of ["starter", "pro"] as const) {
      const facts = getCloudPlanFactSheet(slug);
      expect(facts.dedicatedBusinessNumbers).toBe(1);
      expect(facts.browserVoiceOnly).toBe(false);
    }
  });

  it("keeps Enterprise allowances null instead of inventing values", () => {
    const enterprise = getCloudPlanFactSheet("enterprise");
    expect(enterprise.voiceMinutesIncluded).toBeNull();
    expect(enterprise.dedicatedBusinessNumbers).toBe(1);
    expect(enterprise.browserVoiceOnly).toBe(false);
  });

  it("gives each plan's website chats from the billing catalog", () => {
    expect([getCloudPlanFactSheet("free_cloud"), getCloudPlanFactSheet("starter"), getCloudPlanFactSheet("pro"), getCloudPlanFactSheet("enterprise")].map((facts) => [facts.websiteChatsIncluded, facts.websiteChatMessagesPerConversation])).toEqual([[50, 20], [500, 50], [2_000, 50], [null, 50]]);
    for (const slug of ["free_cloud", "starter", "pro", "enterprise"] as const) expect(getCloudPlanFactSheet(slug).websiteChatsIncluded).toBe(billingPlanCatalog[slug].chatAiTokensIncluded);
  });

  it("indexes every hosted plan", () => {
    expect(Object.keys(cloudPlanFactSheets).sort()).toEqual(
      ["enterprise", "free_cloud", "pro", "starter"],
    );
  });
});
