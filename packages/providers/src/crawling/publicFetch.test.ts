import { gzipSync } from "node:zlib";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The test server listens on loopback, which the real checks refuse.
vi.mock("./urlSafety", async (original) => ({
  ...(await original<typeof import("./urlSafety")>()),
  assertPublicHttpUrl: async (url: string) => new URL(url),
}));

import { createPublicTextFetcher } from "./publicFetch";
import { BlockedAddressError, createGuardedLookup } from "./urlSafety";

let server: Server;
let origin = "";
const allowLoopback = ((_host: string, options: { all?: boolean }, callback: (error: null, address: unknown, family?: number) => void) => (options?.all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4))) as never;

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/robots.txt") return response.end("Sitemap: /sitemap.xml");
    if (request.url === "/moved") { response.writeHead(301, { location: "/robots.txt" }); return response.end(); }
    if (request.url === "/away") { response.writeHead(302, { location: "https://elsewhere.example/" }); return response.end(); }
    if (request.url === "/sitemap.xml.gz") return response.end(gzipSync("<urlset></urlset>"));
    if (request.url === "/big") return response.end("x".repeat(2048));
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("createPublicTextFetcher", () => {
  const fetchText = () => createPublicTextFetcher({ lookup: allowLoopback, maxBytes: 1024 });

  it("reads a file, follows a redirect on the same site, and unpacks gzip", async () => {
    expect(await fetchText()(`${origin}/robots.txt`)).toMatchObject({ status: 200, body: "Sitemap: /sitemap.xml" });
    expect(await fetchText()(`${origin}/moved`)).toMatchObject({ url: `${origin}/robots.txt`, body: "Sitemap: /sitemap.xml" });
    expect(await fetchText()(`${origin}/sitemap.xml.gz`)).toMatchObject({ body: "<urlset></urlset>" });
    expect(await fetchText()(`${origin}/missing`)).toMatchObject({ status: 404 });
  });

  it("refuses a redirect to another site and a response past the size limit", async () => {
    expect(await fetchText()(`${origin}/away`)).toBeNull();
    expect(await fetchText()(`${origin}/big`)).toBeNull();
  });

  it("refuses a host that resolves to a private address", async () => {
    expect(await createPublicTextFetcher()(`${origin}/robots.txt`)).toBeNull();
    const lookup = createGuardedLookup(((_host: string, _options: unknown, callback: (error: null, list: Array<{ address: string; family: number }>) => void) => callback(null, [{ address: "10.0.0.1", family: 4 }])) as never);
    const error = await new Promise<Error | null>((resolve) => lookup("example.com", {}, (cause) => resolve(cause)));
    expect(error).toBeInstanceOf(BlockedAddressError);
  });
});
