import { describe, expect, it } from "vitest";

import { countKnowledgeTokens } from "../knowledgeRanking";
import { PROFILE_PAGE_TOKENS, PROFILE_PRICING_PAGE_TOKENS, profilePageTier, profilePageTokens, profileSource } from "./businessProfile";

describe("profileSource", () => {
  it("takes a page's parts, with what they cost", () => {
    const taken = profileSource("Pricing", ["Starter is $24 a month.", "  Pro is $79 a month. "], 1_000);
    expect(taken?.source).toEqual({ title: "Pricing", text: "Starter is $24 a month.\nPro is $79 a month." });
    expect(taken?.cost).toBe(countKnowledgeTokens("Pricing\n") + countKnowledgeTokens("Starter is $24 a month.\n") + countKnowledgeTokens("Pro is $79 a month.\n"));
  });

  it("stops at the cap with whole parts, so a long page leaves room for the next", () => {
    const part = "Run the installer, then set the database URL and the Redis URL in the environment file. ".repeat(20);
    const guide = Array.from({ length: 30 }, () => part);
    const taken = profileSource("Self-hosting", guide, 16_000, PROFILE_PAGE_TOKENS)!;
    expect(taken.cost).toBeLessThanOrEqual(PROFILE_PAGE_TOKENS);
    expect(taken.source.text.split("\n").every((line) => line === part.trim())).toBe(true);
    expect(taken.source.text.split("\n").length).toBeLessThan(guide.length);
  });

  it("skips a source whose first part doesn't fit what's left, so a shorter one after it still fits", () => {
    const long = ["Starter is $24 a month, with 100 minutes, one number and every integration we offer."];
    const cost = profileSource("Pricing", long, 1_000)!.cost;
    expect(profileSource("Pricing", long, cost - 1)).toBeNull();
    expect(profileSource("Contact", ["Call 555-0100."], cost - 1)).not.toBeNull();
    expect(profileSource("Empty", ["  ", ""], 1_000)).toBeNull();
  });

  it("gives a pricing page more room than other pages", () => {
    expect(profilePageTokens(profilePageTier({ url: "https://acme.test/pricing", title: "", locale: "en" })!)).toBe(PROFILE_PRICING_PAGE_TOKENS);
    expect(profilePageTokens(profilePageTier({ url: "https://acme.test/features/inbox", title: "", locale: "en" })!)).toBe(PROFILE_PAGE_TOKENS);
  });
});
