import { describe, expect, it } from "vitest";

import { LINEAR_TIME_TEST_TIMEOUT_MS, expectLinearTime } from "../../../shared/src/linearTime.testing";
import { countKnowledgeTokens } from "../knowledgeRanking";
import { PROFILE_PAGE_TOKENS, PROFILE_PRICING_PAGE_TOKENS, profilePageTier, profilePageTokens, profileLinkTargets, profileReadingOrder, profileSource, selectProfileSources } from "./businessProfile";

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
    // Whole parts, then whole sentences of the next one up to the cap.
    expect(taken.source.text.split("\n").every((line) => line === part.trim() || part.includes(line))).toBe(true);
    expect(taken.source.text.split("\n").length).toBeLessThan(guide.length);
  });

  it("takes a long part's first lines when the whole part doesn't fit", () => {
    const part = ["Starter is $30 a month or $288 a year.", "Pro is $100 a month or $960 a year.", "Extra minutes cost $0.20 each.".repeat(40)].join("\n");
    const taken = profileSource("Pricing", [part], 1_000, 40)!;
    expect(taken.source.text).toBe("Starter is $30 a month or $288 a year.\nPro is $100 a month or $960 a year.");
  });

  it("takes a long line's first sentences when the whole line doesn't fit", () => {
    const line = `Starter is $30 a month. Pro is $100 a month. ${"Every plan answers calls day and night. ".repeat(40)}`;
    const cap = countKnowledgeTokens("Pricing\n") + countKnowledgeTokens("Starter is $30 a month.\n") + countKnowledgeTokens("Pro is $100 a month.\n");
    expect(profileSource("Pricing", [line], 1_000, cap)!.source.text).toBe("Starter is $30 a month.\nPro is $100 a month.");
  });

  it("skips a source whose first sentence doesn't fit what's left, so a shorter one after it still fits", () => {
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

describe("profileReadingOrder", () => {
  const page = (url: string, title = "") => ({ id: url, title, sourceType: "website", sourceUrl: url });
  const urls = (documents: Array<{ sourceUrl: string | null }>) => documents.map((document) => document.sourceUrl);

  it("reads the main site's top pages, one deeper page per section, uploads, the docs, the rest of each section, then other pages", () => {
    const order = profileReadingOrder([
      page("https://acme.test/solutions/plumbers"), page("https://acme.test/solutions/electricians"), page("https://acme.test/solutions"),
      page("https://docs.acme.test/billing/usage"), page("https://docs.acme.test/billing/overview"), page("https://docs.acme.test/agent/rules"),
      page("https://acme.test/calculator"), page("https://acme.test/"), page("https://acme.test/pricing"), page("https://acme.test/about"),
      { id: "menu", title: "Menu.pdf", sourceType: "upload", sourceUrl: null },
    ], "en");
    expect(urls(order)).toEqual([
      "https://acme.test/pricing", "https://acme.test/solutions", "https://acme.test/", "https://acme.test/about",
      "https://acme.test/solutions/plumbers",
      null,
      // One page per docs section in turn, its overview first.
      "https://docs.acme.test/billing/overview", "https://docs.acme.test/agent/rules", "https://docs.acme.test/billing/usage",
      "https://acme.test/solutions/electricians",
      "https://acme.test/calculator",
    ]);
    expect(order.map((entry) => entry.cap)).toEqual([PROFILE_PRICING_PAGE_TOKENS, PROFILE_PAGE_TOKENS, PROFILE_PAGE_TOKENS, PROFILE_PAGE_TOKENS, 600, PROFILE_PAGE_TOKENS, 400, 400, 400, 600, 600]);
  });
});

describe("selectProfileSources", () => {
  it("reads next the docs page the text read so far links to most, such as one an overview points at", async () => {
    const documents = [
      { id: "home", title: "Home", sourceType: "website", sourceUrl: "https://docs.acme.test/", cap: 400, docs: true },
      { id: "rules", title: "Rules", sourceType: "website", sourceUrl: "https://docs.acme.test/agent/rules", cap: 400, docs: true },
      { id: "countries", title: "Countries", sourceType: "website", sourceUrl: "https://docs.acme.test/numbers/countries", cap: 400, docs: true },
    ];
    const text: Record<string, string[]> = { home: ["Acme answers calls. See [the countries](/numbers/countries/)."], rules: ["Write rules."], countries: ["Numbers in the United States and Canada."] };
    const sources = await selectProfileSources({ snippets: [], documents, parts: async (ids) => new Map(ids.map((id) => [id, text[id] ?? []])) });
    expect(sources.map((source) => source.title)).toEqual(["Home", "Countries", "Rules"]);
  });
});

describe("profileLinkTargets", () => {
  // The regular expression it replaces, which backtracks on a long run of "](" with no ")".
  const previous = (text: string) => [...text.matchAll(/\]\(([^)\s]+)\)|https?:\/\/[^\s)\]"'<>]+/gu)].map((match) => match[1] ?? match[0]);

  it("finds what the regular expression found in markdown and plain text", () => {
    for (const text of [
      "See [the countries](/numbers/countries/) and [plans](https://acme.test/pricing#annual).",
      "Visit https://acme.test/start, or <https://docs.acme.test/a?b=1>.",
      "A broken [link](/no-close and then https://acme.test/after it.",
      "Empty []() and [x](y)(z) and ](a](b) and https:// alone and http://a.",
      "[a](https://acme.test/x) https://acme.test/y)](z)",
      "](](https://acme.test/inside](",
      "",
    ]) expect(profileLinkTargets(text)).toEqual(previous(text));
  });

  it("reads a long run of \"](!\" with no closing parenthesis quickly", () => {
    expectLinearTime({ input: (size) => `](${"](!".repeat(size)}`, run: profileLinkTargets });
    expect(profileLinkTargets(`](${"](!".repeat(200_000)}`)).toEqual([]);
  }, LINEAR_TIME_TEST_TIMEOUT_MS);
});
