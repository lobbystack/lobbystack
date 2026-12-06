import { afterEach, expect, it, vi } from "vitest";

import { BROWSER_TIMEZONE_HEADER, requestBrowserTimezone } from "./browser-timezone";
import { requestJson } from "./request-json";

afterEach(() => { vi.unstubAllGlobals(); });

const withZone = (zone: string) => new Request("http://localhost/api/x", { headers: { [BROWSER_TIMEZONE_HEADER]: zone } });

it("reads an IANA zone name from the request", () => {
  expect(requestBrowserTimezone(withZone("America/Port-au-Prince"))).toBe("America/Port-au-Prince");
  expect(requestBrowserTimezone(withZone("Etc/GMT+5"))).toBe("Etc/GMT+5");
  expect(requestBrowserTimezone(new Request("http://localhost/api/x"))).toBeNull();
  expect(requestBrowserTimezone(withZone("America/New York"))).toBeNull();
  expect(requestBrowserTimezone(withZone("A".repeat(65)))).toBeNull();
});

it("sends the browser's time zone with the dashboard's own requests only", async () => {
  vi.stubGlobal("window", {});
  const fetchMock = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", fetchMock);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  await requestJson("/api/number-trial?businessId=b");
  await requestJson("https://example.com/elsewhere");
  await requestJson("//example.com/elsewhere");
  const headers = fetchMock.mock.calls.map((call) => (call as unknown as [string, RequestInit])[1].headers as Record<string, string>);
  expect(headers[0]?.[BROWSER_TIMEZONE_HEADER]).toBe(zone);
  expect(headers[1]?.[BROWSER_TIMEZONE_HEADER]).toBeUndefined();
  expect(headers[2]?.[BROWSER_TIMEZONE_HEADER]).toBeUndefined();
});
