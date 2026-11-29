import { describe, expect, it } from "vitest";

import { countKnowledgeTokens } from "../knowledgeRanking";
import { wholeProfileSource } from "./businessProfile";

describe("wholeProfileSource", () => {
  it("takes a page whole, with what it costs", () => {
    const taken = wholeProfileSource("Pricing", ["Starter is $24 a month.", "  Pro is $79 a month. "], 1_000);
    expect(taken).toEqual({ source: { title: "Pricing", text: "Starter is $24 a month.\nPro is $79 a month." }, cost: countKnowledgeTokens("Pricing\nStarter is $24 a month.\nPro is $79 a month.\n") });
  });

  it("skips a page that doesn't fit what's left, rather than cutting it, so a shorter one after it still fits", () => {
    const long = ["Starter is $24 a month.", "Pro is $79 a month, with 500 minutes and every integration."];
    const cost = wholeProfileSource("Pricing", long, 1_000)!.cost;
    expect(wholeProfileSource("Pricing", long, cost - 1)).toBeNull();
    expect(wholeProfileSource("Contact", ["Call 555-0100."], cost - 1)).not.toBeNull();
    expect(wholeProfileSource("Empty", ["  ", ""], 1_000)).toBeNull();
  });
});
