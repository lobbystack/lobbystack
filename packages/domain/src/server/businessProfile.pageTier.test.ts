import { describe, expect, it } from "vitest";

import { profilePageTier } from "./businessProfile";

const tier = (url: string | null, title = "", locale = "en") => profilePageTier({ url, title, locale });

describe("profilePageTier", () => {
  it("reads pricing, then services, the home page, about, FAQ and contact", () => {
    expect([
      tier("https://acme.test/pricing"),
      tier("https://acme.test/services/cleaning"),
      tier("https://acme.test/"),
      tier("https://acme.test/about-us"),
      tier("https://acme.test/faq"),
      tier("https://acme.test/contact"),
      tier("https://acme.test/gallery"),
    ]).toEqual([0, 1, 2, 3, 4, 5, 7]);
  });

  it("reads a page's title and accented paths", () => {
    expect(tier("https://acme.test/page-12", "Nos tarifs")).toBe(0);
    expect(tier("https://acme.test/fonctionnalit%C3%A9s", "", "fr")).toBe(1);
  });

  it("leaves out blog posts, listings, legal pages and other languages", () => {
    expect(tier("https://acme.test/blog/our-prices-vs-theirs")).toBeNull();
    expect(tier("https://acme.test/services/news")).toBeNull();
    expect(tier("https://acme.test/actualit%C3%A9s/prix", "", "fr")).toBeNull();
    expect(tier("https://acme.test/tag/pricing")).toBeNull();
    expect(tier("https://acme.test/privacy")).toBeNull();
    expect(tier("https://acme.test/fr/tarifs")).toBeNull();
    expect(tier("https://acme.test/fr/tarifs", "", "fr")).toBe(0);
  });
});
