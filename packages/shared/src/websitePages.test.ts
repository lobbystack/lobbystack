import { describe, expect, it } from "vitest";

import { isPublicWebsiteAddress, parseWebsiteAddress, primaryLanguage, websiteHostProblem, websitePageKey, websitePageKind, websitePathLanguage, withoutTrailingSlashes } from "./websitePages";
import { LINEAR_TIME_TEST_TIMEOUT_MS, expectLinearTime } from "./linearTime.testing";

describe("websitePageKind", () => {
  it.each([
    ["https://x.com/", "general"],
    ["https://x.com/fr/", "general"],
    ["https://x.com/pricing", "pricing"],
    ["https://x.com/pricing/", "pricing"],
    ["https://x.com/pricing/enterprise", "pricing"],
    ["https://x.com/fr/pricing", "pricing"],
    ["https://x.com/fr/tarifs", "pricing"],
    ["https://x.com/fr-CA/prix.html", "pricing"],
    ["https://x.com/es/precios", "pricing"],
    ["https://x.com/sr/cene", "pricing"],
    ["https://x.com/sr/cenovnik", "pricing"],
    ["https://x.com/plans", "pricing"],
    ["https://x.com/fr/plans/", "pricing"],
    ["https://x.com/services/plans", "pricing"],
    ["https://x.com/plans/the-aspen", "other"],
    ["https://x.com/es/planes/casa-del-lago", "other"],
    ["https://x.com/services/treatment-plans", "product"],
    ["https://x.com/features/inbox", "product"],
    ["https://x.com/solutions/dental-clinics", "product"],
    ["https://x.com/fr/solutions/cliniques-dentaires", "product"],
    ["https://x.com/solutions/dental-clinics/pricing", "pricing"],
    ["https://x.com/fr/services/nettoyage/tarifs", "pricing"],
    ["https://x.com/faq/pricing", "pricing"],
    ["https://x.com/solutions/dental-clinics/blog", "product"],
    ["https://x.com/blog/pricing", "blog"],
    ["https://x.com/pricing/self-hosted", "pricing"],
    ["https://x.com/services", "product"],
    ["https://x.com/fr/a-propos", "general"],
    ["https://x.com/faq", "general"],
    ["https://x.com/help/billing", "docs"],
    ["https://x.com/blog/pricing-compared", "blog"],
    ["https://x.com/fr/actualites/annonce", "blog"],
    ["https://x.com/careers", "other"],
    ["https://docs.x.com/api-reference/calls/list-calls", "reference"],
    ["https://x.com/docs/api/reference/webhooks", "reference"],
    ["https://x.com/developers/openapi", "reference"],
    ["https://x.com/swagger-ui/index.html", "reference"],
    ["https://x.com/changelog", "reference"],
    ["https://x.com/fr/docs/release-notes/2026", "reference"],
    ["https://x.com/api/overview", "other"],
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

describe("withoutTrailingSlashes", () => {
  it("drops only the trailing slashes, in one pass even for a long run of them", () => {
    expect(withoutTrailingSlashes("/a/b//")).toBe("/a/b");
    expect(withoutTrailingSlashes("/")).toBe("");
    expect(withoutTrailingSlashes("/a/b")).toBe("/a/b");
    expectLinearTime({ input: (size) => `${"/".repeat(size)}x`, run: withoutTrailingSlashes });
    expectLinearTime({ input: (size) => `/x${"/".repeat(size)}`, run: withoutTrailingSlashes });
    const path = `${"/".repeat(200_000)}x`;
    expect(withoutTrailingSlashes(path)).toBe(path);
    expect(withoutTrailingSlashes(`/x${"/".repeat(200_000)}`)).toBe("/x");
  }, LINEAR_TIME_TEST_TIMEOUT_MS);
});

describe("website addresses", () => {
  it.each(["example.com", "https://www.example.co.uk/path", "http://example.com:8080/docs", "https://café.example", "bücher.de", "example.com."])("accepts %s", (value) => {
    expect(isPublicWebsiteAddress(value)).toBe(true);
  });

  it.each(["nosuchhost", "http://nosuchhost", "https://nosuchhost./", "localhost", "http://localhost:3000", "https://10.0.0.1", "http://[::1]", "printer.local", "router.home.arpa", "https://a..example", "ftp://example.com", "https://user:pass@example.com", "example .com", ""])("rejects %s", (value) => {
    expect(isPublicWebsiteAddress(value)).toBe(false);
  });

  it("says why a host can't be a public website", () => {
    expect(websiteHostProblem("nosuchhost")).toBe("no_domain");
    expect(websiteHostProblem("localhost.")).toBe("local");
    expect(websiteHostProblem("192.168.1.1")).toBe("ip");
    expect(websiteHostProblem("[fe80::1]")).toBe("ip");
    expect(websiteHostProblem("xn--caf-dma.example")).toBeNull();
  });

  it("reads a host with a port as a website, not a scheme", () => {
    expect(parseWebsiteAddress(" example.com:8080/docs ")?.href).toBe("https://example.com:8080/docs");
  });

  it("checks a long adversarial host in linear time", () => {
    for (const host of [(size: number) => "a.".repeat(size), (size: number) => `${"1.".repeat(size)}x`, (size: number) => ".".repeat(size), (size: number) => "a".repeat(2 * size)]) {
      expectLinearTime({ input: host, run: websiteHostProblem });
    }
    expectLinearTime({ input: (size) => `https://${"a-".repeat(size)}x`, run: isPublicWebsiteAddress });
    expect(websiteHostProblem(`${"a.".repeat(200_000)}`)).toBeNull();
    expect(websiteHostProblem(`${"1.".repeat(200_000)}x`)).toBeNull();
    expect(websiteHostProblem(`${".".repeat(200_000)}`)).toBe("no_domain");
    expect(websiteHostProblem("a".repeat(400_000))).toBe("no_domain");
    expect(isPublicWebsiteAddress(`https://${"a-".repeat(100_000)}x`)).toBe(false);
  }, LINEAR_TIME_TEST_TIMEOUT_MS);
});
