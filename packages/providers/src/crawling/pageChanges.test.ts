import { describe, expect, it, vi } from "vitest";

import { LINEAR_TIME_TEST_TIMEOUT_MS, expectLinearTime } from "../../../shared/src/linearTime.testing";
import { checkWebsitePage, normalizedPageText, pageTextFingerprint } from "./pageChanges";

const page = (main: string, extra = "") => `<!doctype html><html><head><title>Clinic</title><script>window.nonce="${Math.random()}"</script><style>body{}</style></head><body><header>Menu</header><nav><a href="/">Home</a></nav><main>${main}</main>${extra}<footer>© 2026 Clinic · Built 2026-11-28T10:00:00Z</footer></body></html>`;

describe("normalizedPageText", () => {
  it("keeps the visible text and drops scripts, styles, navigation, header and footer", () => {
    expect(normalizedPageText(page("<h1>Prices</h1><p>A checkup&nbsp;costs $80 &amp; up.</p>"))).toBe("Prices A checkup costs $80 & up.");
  });

  it("ignores what changes on every request: times, dates, nonces and long numbers", () => {
    const first = pageTextFingerprint(page("<p>Open today. Updated 10:32 am, 2026-11-27.</p><input value=\"x\"><span>token 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b</span><span>id 1732791234</span>"));
    const second = pageTextFingerprint(page("<p>Open today. Updated 4:05 pm, 2026-11-28.</p><input value=\"y\"><span>token 2c26b46b68ffc68ff99b453c1d30413413422d70</span><span>id 1732799999</span>"));
    expect(second.fingerprint).toBe(first.fingerprint);
  });

  it("changes when the content does", () => {
    expect(pageTextFingerprint(page("<p>A checkup costs $80.</p>")).fingerprint).not.toBe(pageTextFingerprint(page("<p>A checkup costs $90.</p>")).fingerprint);
  });

  it("stays fast on elements that never close", () => {
    for (const body of [(size: number) => "<script>".repeat(size), (size: number) => `<p>${"<nav ".repeat(size)}`, (size: number) => "<!--".repeat(size), (size: number) => `${"a-".repeat(size)}${"7".repeat(size)}`]) {
      expectLinearTime({ input: body, run: normalizedPageText });
    }
  }, LINEAR_TIME_TEST_TIMEOUT_MS);
});

describe("checkWebsitePage", () => {
  const html = (body: string, extra: Record<string, string> = {}) => ({ url: "https://example.com/a", status: 200, contentType: "text/html; charset=utf-8", body, ...extra });

  it("sends the stored validators back and reads a 304 as unchanged", async () => {
    const fetchText = vi.fn(async () => ({ url: "https://example.com/a", status: 304, contentType: "", body: "" }));
    await expect(checkWebsitePage(fetchText, "https://example.com/a", { etag: "\"v1\"", lastModified: "Tue, 01 Oct 2026 00:00:00 GMT" })).resolves.toEqual({ kind: "not_modified" });
    expect(fetchText).toHaveBeenCalledWith("https://example.com/a", { ifNoneMatch: "\"v1\"", ifModifiedSince: "Tue, 01 Oct 2026 00:00:00 GMT" });
  });

  it("gives the page's fingerprint and new validators", async () => {
    const result = await checkWebsitePage(async () => html(page("<p>Hello</p>"), { etag: "\"v2\"", lastModified: "Wed, 02 Oct 2026 00:00:00 GMT" }), "https://example.com/a");
    expect(result).toEqual({ kind: "page", etag: "\"v2\"", lastModified: "Wed, 02 Oct 2026 00:00:00 GMT", fingerprint: pageTextFingerprint(page("<p>Hello</p>")).fingerprint, textLength: 5 });
  });

  it("reads 404 and 410 as gone, and anything else it can't use as unreadable", async () => {
    await expect(checkWebsitePage(async () => ({ ...html(""), status: 404 }), "https://example.com/a")).resolves.toEqual({ kind: "gone" });
    await expect(checkWebsitePage(async () => ({ ...html(""), status: 410 }), "https://example.com/a")).resolves.toEqual({ kind: "gone" });
    await expect(checkWebsitePage(async () => ({ ...html(""), status: 500 }), "https://example.com/a")).resolves.toEqual({ kind: "unreadable" });
    await expect(checkWebsitePage(async () => ({ ...html("{}"), contentType: "application/json" }), "https://example.com/a")).resolves.toEqual({ kind: "unreadable" });
    await expect(checkWebsitePage(async () => null, "https://example.com/a")).resolves.toEqual({ kind: "unreadable" });
  });
});
