import { describe, expect, it } from "vitest";

import { primaryLanguage, websitePageKey, websitePageKind, websitePathLanguage } from "./websitePages";

describe("websitePageKind", () => {
  it.each([
    ["https://x.com/", "general"],
    ["https://x.com/fr/", "general"],
    ["https://x.com/pricing", "product"],
    ["https://x.com/es/precios", "product"],
    ["https://x.com/sr/cene", "product"],
    ["https://x.com/features/inbox", "product"],
    ["https://x.com/fr/a-propos", "general"],
    ["https://x.com/faq", "general"],
    ["https://x.com/help/billing", "docs"],
    ["https://x.com/blog/pricing-compared", "blog"],
    ["https://x.com/fr/actualites/annonce", "blog"],
    ["https://x.com/careers", "other"],
  ] as const)("%s is a %s page", (url, kind) => {
    expect(websitePageKind(url)).toBe(kind);
  });
});

describe("websitePathLanguage", () => {
  it("reads a locale prefix and leaves other first segments alone", () => {
    expect(websitePathLanguage("https://x.com/fr/tarifs")).toBe("fr");
    expect(websitePathLanguage("https://x.com/pt-BR/precos")).toBe("pt");
    expect(websitePathLanguage("https://x.com/pricing")).toBeNull();
    expect(websitePathLanguage("https://x.com/zz/page")).toBeNull();
  });
});

describe("websitePageKey", () => {
  it("gives a page's language copies one key", () => {
    expect(websitePageKey("https://www.x.com/fr/pricing/")).toBe(websitePageKey("https://x.com/pricing"));
    expect(websitePageKey("https://x.com/fr/")).toBe(websitePageKey("https://x.com/"));
    expect(websitePageKey("https://x.com/about")).not.toBe(websitePageKey("https://x.com/pricing"));
  });
});

describe("primaryLanguage", () => {
  it("lowercases a tag's first subtag", () => {
    expect(primaryLanguage("en-US")).toBe("en");
    expect(primaryLanguage("sr_Latn")).toBe("sr");
    expect(primaryLanguage("")).toBeNull();
  });
});
