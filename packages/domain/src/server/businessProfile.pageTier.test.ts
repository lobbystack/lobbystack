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

  it("reads white label and partner pages with the products, and a docs site after the main site's pages", () => {
    expect(tier("https://acme.test/white-label")).toBe(1);
    expect(tier("https://acme.test/partners")).toBe(1);
    expect(tier("https://acme.test/calculator")).toBe(7);
    // A docs site's home and its integration guides are docs, not the business's home or products.
    expect(tier("https://docs.acme.test/")).toBe(8);
    expect(tier("https://docs.acme.test/integrations/google-calendar")).toBe(8);
    expect(tier("https://acme.test/help/billing")).toBe(8);
  });

  it("leaves out API reference and changelog pages", () => {
    expect(tier("https://docs.acme.test/api-reference/calls/list-calls")).toBeNull();
    expect(tier("https://acme.test/changelog")).toBeNull();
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
