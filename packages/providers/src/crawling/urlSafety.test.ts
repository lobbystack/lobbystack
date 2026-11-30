import { describe, expect, it } from "vitest";

import { assertPublicHttpUrl, WebsiteNotFoundError } from "./urlSafety";

describe("website crawl URL safety", () => {
  it("accepts public HTTP hosts", async () => {
    await expect(assertPublicHttpUrl("https://example.com/docs", async () => [{ address: "93.184.216.34" }])).resolves.toMatchObject({ hostname: "example.com" });
  });

  it.each(["http://127.0.0.1", "http://10.0.0.1", "http://169.254.169.254/latest", "http://[::1]", "ftp://example.com/file"])("rejects unsafe URL %s", async (url) => {
    await expect(assertPublicHttpUrl(url, async () => [{ address: "93.184.216.34" }])).rejects.toThrow();
  });

  it("rejects public hostnames that resolve privately", async () => {
    await expect(assertPublicHttpUrl("https://example.com", async () => [{ address: "192.168.1.2" }])).rejects.toThrow("public address");
  });

  it("says a host that doesn't exist is not found, so nothing tries it again", async () => {
    const missing = async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND nosuchhost.example"), { code: "ENOTFOUND", syscall: "getaddrinfo" }); };
    await expect(assertPublicHttpUrl("https://nosuchhost.example", missing)).rejects.toBeInstanceOf(WebsiteNotFoundError);
    await expect(assertPublicHttpUrl("https://nosuchhost.example", missing)).rejects.toMatchObject({ websiteNotFound: true, transient: false });
  });

  it.each(["EAI_AGAIN", "ETIMEOUT", "ESERVFAIL"])("leaves a lookup that failed with %s as a plain error that can be tried again", async (code) => {
    const error = Object.assign(new Error(`getaddrinfo ${code} example.com`), { code });
    const failed = assertPublicHttpUrl("https://example.com", async () => { throw error; });
    await expect(failed).rejects.toBe(error);
  });
});
