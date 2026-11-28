import { describe, expect, it } from "vitest";

import { pagesInLanguage, rankPages, selectWebsitePages } from "./pageSelection";

const urls = (pages: Array<{ url: string }>) => pages.map((page) => page.url);

describe("rankPages", () => {
  it("puts pricing and product pages first, then home, about and contact, then docs, then the rest, then the blog", () => {
    const pages = ["https://x.com/blog/vs-competitor-pricing", "https://x.com/careers", "https://x.com/docs/setup", "https://x.com/contact", "https://x.com/features/inbox", "https://x.com/", "https://x.com/pricing"].map((url) => ({ url }));
    expect(urls(rankPages(pages))).toEqual(["https://x.com/pricing", "https://x.com/features/inbox", "https://x.com/", "https://x.com/contact", "https://x.com/docs/setup", "https://x.com/careers", "https://x.com/blog/vs-competitor-pricing"]);
  });
});

describe("pagesInLanguage", () => {
  it("keeps the business's language from hreflang and locale prefixes, and pages that don't say take the home page's", () => {
    const pages = [{ url: "https://x.com/", language: "en" }, { url: "https://x.com/fr/" }, { url: "https://x.com/es/precios" }, { url: "https://x.com/sr/cene" }, { url: "https://x.com/blog/post" }, { url: "https://x.com/pricing", language: "en" }];
    expect(urls(pagesInLanguage(pages, "en"))).toEqual(["https://x.com/", "https://x.com/blog/post", "https://x.com/pricing"]);
    expect(urls(pagesInLanguage(pages, "fr"))).toEqual(["https://x.com/fr/"]);
  });

  it("takes pages without a prefix as the business's language when none declares it", () => {
    const pages = [{ url: "https://x.com/" }, { url: "https://x.com/fr/" }, { url: "https://x.com/about" }];
    expect(urls(pagesInLanguage(pages, "en"))).toEqual(["https://x.com/", "https://x.com/about"]);
  });

  it("keeps the site's own language when the business has none yet", () => {
    const pages = [{ url: "https://x.com/", language: "fr" }, { url: "https://x.com/en/" }, { url: "https://x.com/tarifs" }];
    expect(urls(pagesInLanguage(pages, null))).toEqual(["https://x.com/", "https://x.com/tarifs"]);
  });

  it("keeps every page when none is in the business's language", () => {
    const pages = [{ url: "https://x.com/", language: "de" }, { url: "https://x.com/preise", language: "de" }];
    expect(urls(pagesInLanguage(pages, "en"))).toEqual(urls(pages));
  });
});

describe("selectWebsitePages", () => {
  it("skips sign-in, cart, account and legal pages", () => {
    const pages = ["https://x.com/login", "https://x.com/cart", "https://x.com/my-account/orders", "https://x.com/privacy-policy", "https://x.com/fr/terms", "https://x.com/services"].map((url) => ({ url }));
    expect(selectWebsitePages(pages, { locale: "en", limit: 10 })).toEqual(["https://x.com/services"]);
  });

  it("reads each page once, skips files, and stops at the limit", () => {
    const pages = [{ url: "https://x.com/blog/a" }, { url: "https://x.com/pricing#plans" }, { url: "https://x.com/pricing" }, { url: "https://x.com/menu.pdf" }, { url: "https://x.com/about" }];
    expect(selectWebsitePages(pages, { locale: "en", limit: 2 })).toEqual(["https://x.com/pricing", "https://x.com/about"]);
  });
});
