import { describe, expect, it, vi } from "vitest";

import { discoverSitemapPages, onSite, parseSitemap, sitemapsFromRobots } from "./sitemap";

describe("sitemapsFromRobots", () => {
  it("reads every Sitemap line, relative ones against the site", () => {
    const robots = "User-agent: *\nDisallow: /admin\nSitemap: https://example.com/a.xml\nsitemap:/b.xml\nSitemap: not a url";
    expect(sitemapsFromRobots(robots, new URL("https://example.com/"))).toEqual(["https://example.com/a.xml", "https://example.com/b.xml", "https://example.com/not"]);
  });
});

describe("parseSitemap", () => {
  it("lists an index's sitemaps", () => {
    expect(parseSitemap("<sitemapindex><sitemap><loc>https://example.com/one.xml</loc></sitemap><sitemap><loc> <![CDATA[https://example.com/two.xml]]> </loc></sitemap></sitemapindex>").sitemaps).toEqual(["https://example.com/one.xml", "https://example.com/two.xml"]);
  });

  it("lists pages with their hreflang alternates and decodes entities", () => {
    const parsed = parseSitemap(`<urlset><url><loc>https://example.com/a?x=1&amp;y=2</loc><xhtml:link rel="alternate" hreflang="fr" href="https://example.com/fr/a"/><xhtml:link rel='alternate' hreflang='en' href='https://example.com/a?x=1&amp;y=2'/></url></urlset>`);
    expect(parsed.pages).toEqual([{ url: "https://example.com/a?x=1&y=2", alternates: [{ language: "fr", url: "https://example.com/fr/a" }, { language: "en", url: "https://example.com/a?x=1&y=2" }] }]);
  });

  it("reads namespaced tags, attributes on url, comments and uppercase names", () => {
    const parsed = parseSitemap(`<?xml version="1.0"?><ns:urlset xmlns:ns="http://www.sitemaps.org/schemas/sitemap/0.9"><!-- <url><loc>https://example.com/commented</loc></url> --><ns:url id="1"><ns:LOC>https://example.com/b</ns:LOC><ns:lastmod>2026-01-01</ns:lastmod></ns:url><ns:url><ns:loc></ns:loc></ns:url><url><loc><![CDATA[https://example.com/c?a=<1>]]></loc></url></ns:urlset>`);
    expect(parsed.pages).toEqual([{ url: "https://example.com/b", alternates: [] }, { url: "https://example.com/c?a=<1>", alternates: [] }]);
    expect(parsed.sitemaps).toEqual([]);
  });

  it("stays fast on bodies with many tags that never close", () => {
    const started = performance.now();
    expect(parseSitemap("<url>".repeat(200_000))).toEqual({ sitemaps: [], pages: [] });
    expect(parseSitemap("<sitemap>".repeat(200_000))).toEqual({ sitemaps: [], pages: [] });
    expect(parseSitemap(`<url>${"<loc>".repeat(200_000)}</url>`)).toEqual({ sitemaps: [], pages: [] });
    expect(parseSitemap(`<url><loc>https://example.com/</loc>${"<xhtml:link rel=\"alternate\"/>".repeat(200_000)}</url>`).pages).toEqual([{ url: "https://example.com/", alternates: [] }]);
    expect(parseSitemap(`<url><loc>https://example.com/</loc>${"<xhtml:link ".repeat(200_000)}`).pages).toEqual([]);
    expect(parseSitemap("<url ".repeat(200_000)).pages).toEqual([]);
    expect(parseSitemap("<![CDATA[".repeat(200_000)).pages).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("reads at most 50,000 entries from one file", () => {
    const parsed = parseSitemap(`<urlset>${"<url><loc>https://example.com/p</loc></url>".repeat(50_010)}</urlset>`);
    expect(parsed.pages).toHaveLength(50_000);
  });

  it("reads a text sitemap", () => {
    expect(parseSitemap("https://example.com/\nhttps://example.com/about\n").pages.map((page) => page.url)).toEqual(["https://example.com/", "https://example.com/about"]);
  });
});

describe("onSite", () => {
  it("matches the host with or without www, under the root's path", () => {
    const root = new URL("https://www.example.com/shop/");
    expect(onSite(root, "https://example.com/shop/item")).toBe(true);
    expect(onSite(root, "https://example.com/shop")).toBe(true);
    expect(onSite(root, "https://example.com/shopping")).toBe(false);
    expect(onSite(root, "https://other.example/shop/item")).toBe(false);
  });
});

describe("discoverSitemapPages", () => {
  it("follows indexes, gives each page its own hreflang, and stops at sitemaps on other sites", async () => {
    const files: Record<string, string> = {
      "https://example.com/robots.txt": "Sitemap: https://example.com/index.xml",
      "https://example.com/index.xml": "<sitemapindex><sitemap><loc>https://example.com/pages.xml</loc></sitemap><sitemap><loc>https://example.com/index.xml</loc></sitemap><sitemap><loc>https://cdn.other.example/x.xml</loc></sitemap></sitemapindex>",
      "https://example.com/pages.xml": `<urlset><url><loc>https://example.com/fr/prix</loc><xhtml:link rel="alternate" hreflang="fr-FR" href="https://example.com/fr/prix"/><xhtml:link rel="alternate" hreflang="x-default" href="https://example.com/fr/prix"/></url><url><loc>https://example.com/pricing</loc></url></urlset>`,
    };
    const fetchText = vi.fn(async (url: string) => (files[url] ? { url, status: 200, contentType: "application/xml", body: files[url] } : null));
    expect(await discoverSitemapPages(new URL("https://example.com/"), fetchText)).toEqual([{ url: "https://example.com/fr/prix", language: "fr" }, { url: "https://example.com/pricing", language: null }]);
    expect(fetchText).not.toHaveBeenCalledWith("https://cdn.other.example/x.xml");
    expect(fetchText).not.toHaveBeenCalledWith("https://example.com/sitemap.xml");
  });

  it("falls back to /sitemap.xml, and finds nothing on a site without one", async () => {
    const fetchText = vi.fn(async (url: string) => (url === "https://example.com/sitemap.xml" ? { url, status: 200, contentType: "text/xml", body: "<urlset><url><loc>https://example.com/</loc></url></urlset>" } : { url, status: 404, contentType: "text/html", body: "" }));
    expect(await discoverSitemapPages(new URL("https://example.com/"), fetchText)).toEqual([{ url: "https://example.com/", language: null }]);
    expect(await discoverSitemapPages(new URL("https://example.com/"), async () => null)).toEqual([]);
  });
});
