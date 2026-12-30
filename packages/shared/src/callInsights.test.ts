import { describe, expect, it } from "vitest";

import { MAX_CALL_INSIGHT_ITEM_LENGTH, MAX_CALL_INSIGHT_KEY_FACTS, MAX_CALL_INSIGHT_NEXT_STEPS, sanitizeCallInsights } from "./callInsights";

describe("sanitizeCallInsights", () => {
  it("normalizes, deduplicates, and bounds valid insights", () => {
    const long = `  ${"Caller needs an afternoon slot ".repeat(10)} `;
    const result = sanitizeCallInsights({
      intent: "book",
      keyFacts: ["  Prefers Tuesday ", "prefers tuesday", "", "Has a dog", "Fact 3", "Fact 4", "Fact 5", "Fact 6"],
      nextSteps: [long, "Confirm address", "Call back", "Extra step"],
      sentimentStart: "negative",
      sentimentEnd: "neutral",
    });

    expect(result).toEqual({
      intent: "book",
      keyFacts: ["Prefers Tuesday", "Has a dog", "Fact 3", "Fact 4", "Fact 5"],
      nextSteps: [expect.any(String), "Confirm address", "Call back"],
      sentimentStart: "negative",
      sentimentEnd: "neutral",
    });
    expect(result?.keyFacts).toHaveLength(MAX_CALL_INSIGHT_KEY_FACTS);
    expect(result?.nextSteps).toHaveLength(MAX_CALL_INSIGHT_NEXT_STEPS);
    expect(result?.nextSteps[0]?.length).toBeLessThanOrEqual(MAX_CALL_INSIGHT_ITEM_LENGTH);
  });

  it("accepts empty keyFacts and nextSteps arrays", () => {
    expect(sanitizeCallInsights({
      intent: "hours_or_location",
      keyFacts: [],
      nextSteps: [],
      sentimentStart: "neutral",
      sentimentEnd: "positive",
    })).toEqual({
      intent: "hours_or_location",
      keyFacts: [],
      nextSteps: [],
      sentimentStart: "neutral",
      sentimentEnd: "positive",
    });
  });

  it.each([
    null,
    undefined,
    "invalid",
    [],
    { intent: "unknown", keyFacts: [], nextSteps: [], sentimentStart: "neutral", sentimentEnd: "neutral" },
    { intent: "book", keyFacts: [], nextSteps: [], sentimentStart: "angry", sentimentEnd: "neutral" },
    { intent: "book", keyFacts: [], nextSteps: [], sentimentStart: "neutral", sentimentEnd: "happy" },
    { intent: "book", keyFacts: "not-an-array", nextSteps: [], sentimentStart: "neutral", sentimentEnd: "neutral" },
    { intent: "book", keyFacts: [], nextSteps: null, sentimentStart: "neutral", sentimentEnd: "neutral" },
  ])("rejects malformed insights payload %j", (payload) => {
    expect(sanitizeCallInsights(payload)).toBeNull();
  });
});
