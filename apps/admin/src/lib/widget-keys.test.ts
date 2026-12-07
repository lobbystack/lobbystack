import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultWidgetConfig, widgetConfigSchema } from "@lobbystack/shared";

const lookups = vi.hoisted(() => ({
  keys: [] as Array<{ business_id: string; widget_key_id: string }>,
  rows: [] as Array<{ config: unknown; defaultLocale: string }>,
}));

vi.mock("./api-helpers", () => ({
  getWorkerDatabase: () => ({ db: { execute: async () => ({ rows: lookups.keys }) } }),
}));
vi.mock("@lobbystack/db", async (importOriginal) => {
  // The key's row, read through a transaction's select chain.
  const query = { from: () => query, innerJoin: () => query, where: () => query, limit: async () => lookups.rows };
  return {
    ...(await importOriginal<typeof import("@lobbystack/db")>()),
    withBusinessTransaction: async (_db: unknown, _context: unknown, run: (tx: unknown) => unknown) => await run({ select: () => query }),
  };
});

import { createWidgetSessionToken, hashWidgetKey, isAllowedWidgetOrigin, loadWidgetAppearance, normalizeOrigin, normalizeAllowedOrigins, requestIpHash, serializeWidgetKeyConfig, verifyWidgetSessionToken } from "./widget-keys";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("widget key hashing and origin policy", () => {
  it("hashes widget keys deterministically", () => {
    expect(hashWidgetKey("wk_live_abc")).toBe(hashWidgetKey("  wk_live_abc  "));
    expect(hashWidgetKey("wk_live_abc")).not.toBe(hashWidgetKey("wk_live_abd"));
  });

  it("hashes every address in one IPv6 /64 as one client", () => {
    vi.stubEnv("TRUSTED_CLIENT_IP_HEADER", "x-real-ip");
    const hash = (ip: string) => requestIpHash(new Request("https://app.example.test", { headers: { "x-real-ip": ip } }));
    expect(hash("2001:db8::1")).toBe(hash("2001:db8::abcd:2"));
    expect(hash("2001:db8::1")).not.toBe(hash("2001:db8:0:1::1"));
    expect(hash("203.0.113.10")).not.toBe(hash("203.0.113.11"));
  });

  it("normalizes origins, stripping trailing slashes", () => {
    expect(normalizeOrigin("https://example.com/")).toBe("https://example.com");
    expect(normalizeOrigin("https://example.com:8443")).toBe("https://example.com:8443");
    expect(normalizeAllowedOrigins(["https://a.com", "https://a.com/", 42, "https://b.com"])).toEqual(new Set(["https://a.com", "https://b.com"]));
  });

  it("mirrors the static web voice allowlist and trusts the admin origin for the iframe", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("APP_BASE_URL", "https://app.lobbystack.com");
    const allowed = ["https://example.com", "https://www.example.com"];
    expect(isAllowedWidgetOrigin("https://example.com", allowed)).toBe(true);
    expect(isAllowedWidgetOrigin("https://example.com/", allowed)).toBe(true);
    expect(isAllowedWidgetOrigin("https://evil.com", allowed)).toBe(false);
    expect(isAllowedWidgetOrigin("http://localhost:3000", allowed)).toBe(true);
    expect(isAllowedWidgetOrigin("https://app.lobbystack.com", allowed)).toBe(true);
  });

  it("serializes config with defaults and strict schema output", () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("APP_BASE_URL", "");
    const row = {
      id: "00000000-0000-4000-8000-000000000001",
      status: "active",
      label: "Site",
      allowedOrigins: ["https://example.com/"],
      config: { color: "#123456" },
      lastUsedAt: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    const key = serializeWidgetKeyConfig(row);
    expect(key.config.color).toBe("#123456");
    expect(key.config.position).toBe(defaultWidgetConfig.position);
    expect(key.allowedOrigins).toEqual(["https://example.com"]);
    expect(widgetConfigSchema.safeParse(key.config).success).toBe(true);
  });

  it("binds signed sessions to the visitor and normalized parent origin", () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("WIDGET_SESSION_SECRET", "session-secret");
    const created = createWidgetSessionToken({
      widgetKeyId: "00000000-0000-4000-8000-000000000010",
      businessId: "00000000-0000-4000-8000-000000000011",
      visitorId: "00000000-0000-4000-8000-000000000012",
      origin: "https://example.com/",
    });
    expect(verifyWidgetSessionToken(created.token)).toMatchObject({
      widgetKeyId: "00000000-0000-4000-8000-000000000010",
      businessId: "00000000-0000-4000-8000-000000000011",
      visitorId: "00000000-0000-4000-8000-000000000012",
      origin: "https://example.com",
    });
  });

  it("rejects expired or tampered widget sessions", () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("WIDGET_SESSION_SECRET", "session-secret");
    const expired = createWidgetSessionToken({
      widgetKeyId: "00000000-0000-4000-8000-000000000010",
      businessId: "00000000-0000-4000-8000-000000000011",
      visitorId: "00000000-0000-4000-8000-000000000012",
      origin: "https://example.com",
      ttlSeconds: -1,
    });
    expect(verifyWidgetSessionToken(expired.token)).toBeNull();
    expect(verifyWidgetSessionToken(`${expired.token.slice(0, -1)}x`)).toBeNull();
  });
});

describe("what the loader takes from the dashboard", () => {
  beforeEach(() => {
    lookups.keys = [{ business_id: "00000000-0000-4000-8000-000000000011", widget_key_id: "00000000-0000-4000-8000-000000000010" }];
  });

  it("sends the business's language along with the bubble look", async () => {
    lookups.rows = [{ config: { color: "#112233" }, defaultLocale: "fr" }];
    await expect(loadWidgetAppearance("wk_live_abc")).resolves.toEqual({ color: "#112233", defaultLocale: "fr" });
  });

  it("sends the language the key sets apart from the business's, so the host page's language can come between them", async () => {
    lookups.rows = [{ config: { localeOverride: "es", position: "bottom-left" }, defaultLocale: "fr" }];
    await expect(loadWidgetAppearance("wk_live_abc")).resolves.toEqual({ position: "bottom-left", locale: "es", defaultLocale: "fr" });
  });

  it("sends English for an English-speaking business", async () => {
    lookups.rows = [{ config: {}, defaultLocale: "en" }];
    await expect(loadWidgetAppearance("wk_live_abc")).resolves.toEqual({ defaultLocale: "en" });
  });

  it("sends Serbian for a Serbian business, and English for a caller language the widget doesn't show", async () => {
    lookups.rows = [{ config: {}, defaultLocale: "sr" }];
    await expect(loadWidgetAppearance("wk_live_abc")).resolves.toEqual({ defaultLocale: "sr" });
    lookups.rows = [{ config: {}, defaultLocale: "de" }];
    await expect(loadWidgetAppearance("wk_live_abc")).resolves.toEqual({ defaultLocale: "en" });
  });

  it("sends nothing for an unknown key", async () => {
    lookups.keys = [];
    await expect(loadWidgetAppearance("wk_live_unknown")).resolves.toBeNull();
  });
});
