import { createHmac } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  INSTAGRAM_NON_EXPIRING_TOKEN_EXPIRES_AT,
  InstagramApiError,
  InstagramProvider,
  isNonExpiringInstagramTokenDate,
  nonExpiringInstagramTokenDate,
  splitInstagramText,
  verifyInstagramWebhookSignature,
} from "./instagram";

const provider = new InstagramProvider({ appId: "app-id", appSecret: "app-secret", redirectUri: "https://app.example.test/api/integrations/instagram/callback" });
const unifiedProvider = new InstagramProvider({ appId: "meta-app-id", appSecret: "meta-app-secret", redirectUri: "https://app.example.test/api/integrations/instagram/callback", loginConfigId: "cfg-123" });

afterEach(() => { vi.unstubAllGlobals(); });

describe("Instagram provider", () => {
  it("asks for business login with only the messaging scopes", () => {
    const url = new URL(provider.buildAuthorizationUrl({ state: "state-1" }));
    expect(url.origin + url.pathname).toBe("https://www.instagram.com/oauth/authorize");
    expect(url.searchParams.get("scope")).toBe("instagram_business_basic,instagram_business_manage_messages");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.has("force_reauth")).toBe(false);
  });

  it("asks Instagram to log in again when switching accounts", () => {
    const url = new URL(provider.buildAuthorizationUrl({ state: "state-1", forceReauth: true }));
    expect(url.searchParams.get("force_reauth")).toBe("true");
  });

  it("exchanges the code for a long-lived token", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [{ access_token: "short", user_id: "1", permissions: "instagram_business_basic,instagram_business_manage_messages" }] }))
      .mockResolvedValueOnce(Response.json({ access_token: "long", token_type: "bearer", expires_in: 5_183_944 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(provider.exchangeCode("code-1#_")).resolves.toEqual({ accessToken: "long", expiresIn: 5_183_944, permissions: ["instagram_business_basic", "instagram_business_manage_messages"] });
    expect(new URLSearchParams(String((fetchMock.mock.calls[0]![1] as RequestInit).body)).get("code")).toBe("code-1");
    const longLivedUrl = new URL(String(fetchMock.mock.calls[1]![0]));
    expect(longLivedUrl.searchParams.get("grant_type")).toBe("ig_exchange_token");
    expect(longLivedUrl.searchParams.get("access_token")).toBe("short");
  });

  it("marks an expired token as needing a reconnect and keeps provider text out of the error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "Error validating access token: customer said hi", type: "OAuthException", code: 190 } }, { status: 400 })));
    const error = await provider.sendTextMessage({ accessToken: "t", instagramUserId: "17841", recipientId: "igsid", text: "Hello" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(InstagramApiError);
    expect(error).toMatchObject({ reconnectRequired: true, permanent: true, code: 190 });
    expect((error as Error).message).not.toContain("customer");
  });

  it("treats a rate limit as worth retrying", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: 4 } }, { status: 400 })));
    await expect(provider.sendTextMessage({ accessToken: "t", instagramUserId: "1", recipientId: "2", text: "Hi" })).rejects.toMatchObject({ permanent: false, reconnectRequired: false });
  });

  it("sends a text message to the person and returns its ID", async () => {
    const fetchMock = vi.fn(async () => Response.json({ recipient_id: "igsid", message_id: "mid-1" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(provider.sendTextMessage({ accessToken: "token", instagramUserId: "17841", recipientId: "igsid", text: "Hello" })).resolves.toEqual({ messageId: "mid-1" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://graph.instagram.com/v26.0/17841/messages");
    expect(JSON.parse(String(init.body))).toEqual({ recipient: { id: "igsid" }, message: { text: "Hello" } });
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer token");
  });

  it("refreshes a legacy long-lived token via graph.instagram.com", async () => {
    const fetchMock = vi.fn(async () => Response.json({ access_token: "refreshed", expires_in: 5_184_000 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(provider.refreshAccessToken("old-token")).resolves.toEqual({ accessToken: "refreshed", expiresIn: 5_184_000 });
    const [requestUrl] = fetchMock.mock.calls[0] as unknown as [URL | string];
    const url = new URL(String(requestUrl));
    expect(url.origin + url.pathname).toBe("https://graph.instagram.com/refresh_access_token");
    expect(url.searchParams.get("grant_type")).toBe("ig_refresh_token");
    expect(url.searchParams.get("access_token")).toBe("old-token");
  });
});

describe("Instagram provider (Meta Unified Login)", () => {
  it("activates Unified Login only when loginConfigId is non-empty", () => {
    expect(unifiedProvider.isUnifiedLogin).toBe(true);
    expect(provider.isUnifiedLogin).toBe(false);
    expect(new InstagramProvider({ appId: "a", appSecret: "s", redirectUri: "https://app.example.test/cb", loginConfigId: "   " }).isUnifiedLogin).toBe(false);
  });

  it("builds a Facebook Business Login authorization URL with config_id and no scope or enable_fb_login", () => {
    const url = new URL(unifiedProvider.buildAuthorizationUrl({ state: "state-1" }));
    expect(url.origin + url.pathname).toBe("https://www.facebook.com/v26.0/dialog/oauth");
    expect(url.searchParams.get("client_id")).toBe("meta-app-id");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.example.test/api/integrations/instagram/callback");
    expect(url.searchParams.get("config_id")).toBe("cfg-123");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("override_default_response_type")).toBe("true");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.has("scope")).toBe(false);
    expect(url.searchParams.has("enable_fb_login")).toBe(false);
    expect(url.searchParams.has("force_reauth")).toBe(false);
    expect(url.searchParams.has("prompt")).toBe(false);
  });

  it("sets prompt=login when forceReauth is true", () => {
    const url = new URL(unifiedProvider.buildAuthorizationUrl({ state: "state-1", forceReauth: true }));
    expect(url.searchParams.get("prompt")).toBe("login");
    expect(url.searchParams.has("force_reauth")).toBe(false);
  });

  it("exchanges a code in a single step for a non-expiring SUAT and reads granted permissions", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ access_token: "suat-token", token_type: "bearer" }))
      .mockResolvedValueOnce(Response.json({
        data: [
          { permission: "instagram_basic", status: "granted" },
          { permission: "instagram_manage_messages", status: "granted" },
          { permission: "pages_show_list", status: "declined" },
        ],
      }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(unifiedProvider.exchangeCode("code-1#_")).resolves.toEqual({
      accessToken: "suat-token",
      expiresIn: null,
      permissions: ["instagram_basic", "instagram_manage_messages"],
    });

    const tokenUrl = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(tokenUrl.origin + tokenUrl.pathname).toBe("https://graph.facebook.com/v26.0/oauth/access_token");
    expect(tokenUrl.searchParams.get("client_id")).toBe("meta-app-id");
    expect(tokenUrl.searchParams.get("client_secret")).toBe("meta-app-secret");
    expect(tokenUrl.searchParams.get("redirect_uri")).toBe("https://app.example.test/api/integrations/instagram/callback");
    expect(tokenUrl.searchParams.get("code")).toBe("code-1");

    const [permsUrl, permsInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(permsUrl).toBe("https://graph.facebook.com/v26.0/me/permissions");
    expect((permsInit.headers as Record<string, string>).authorization).toBe("Bearer suat-token");
  });

  it("treats expires_in: 0 as a non-expiring SUAT and keeps positive expires_in", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ access_token: "suat-zero", expires_in: 0 }))
      .mockResolvedValueOnce(Response.json({ data: [{ permission: "instagram_manage_messages", status: "granted" }] }))
      .mockResolvedValueOnce(Response.json({ access_token: "expiring-token", expires_in: 5_184_000 }))
      .mockResolvedValueOnce(Response.json({ data: [{ permission: "instagram_manage_messages", status: "granted" }] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(unifiedProvider.exchangeCode("code-zero")).resolves.toMatchObject({ accessToken: "suat-zero", expiresIn: null });
    await expect(unifiedProvider.exchangeCode("code-expiring")).resolves.toMatchObject({ accessToken: "expiring-token", expiresIn: 5_184_000 });
  });

  it("discovers the assigned Instagram account via /me/assigned_instagram_accounts", async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: [{ id: "17841400001234", username: "acme.studio" }] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(unifiedProvider.getAccount("suat-token")).resolves.toEqual({ instagramUserId: "17841400001234", username: "acme.studio" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.toString()).toBe("https://graph.facebook.com/v26.0/me/assigned_instagram_accounts?fields=id%2Cusername");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer suat-token");
  });

  it("throws a clear error when no assigned Instagram accounts are returned", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
    await expect(unifiedProvider.getAccount("suat-token")).rejects.toMatchObject({
      name: "InstagramApiError",
      status: 502,
      message: expect.stringContaining("no assigned Instagram accounts"),
    });
  });

  it("subscribes to webhooks and sends messages via graph.facebook.com", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(Response.json({ recipient_id: "igsid", message_id: "mid-fb-1" }));
    vi.stubGlobal("fetch", fetchMock);

    await unifiedProvider.subscribeToMessages({ accessToken: "suat-token", instagramUserId: "17841" });
    await expect(unifiedProvider.sendTextMessage({ accessToken: "suat-token", instagramUserId: "17841", recipientId: "igsid", text: "Hello" })).resolves.toEqual({ messageId: "mid-fb-1" });

    const [subUrl, subInit] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(subUrl.toString()).toBe("https://graph.facebook.com/v26.0/17841/subscribed_apps?subscribed_fields=messages");
    expect(subInit.method).toBe("POST");
    expect((subInit.headers as Record<string, string>).authorization).toBe("Bearer suat-token");

    const [sendUrl, sendInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(sendUrl).toBe("https://graph.facebook.com/v26.0/17841/messages");
    expect((sendInit.headers as Record<string, string>).authorization).toBe("Bearer suat-token");
  });

  it("short-circuits refreshAccessToken without making network requests", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(unifiedProvider.refreshAccessToken("suat-token")).resolves.toEqual({ accessToken: "suat-token", expiresIn: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("recognizes the non-expiring token sentinel date", () => {
    const sentinel = nonExpiringInstagramTokenDate();
    expect(sentinel.toISOString()).toBe(INSTAGRAM_NON_EXPIRING_TOKEN_EXPIRES_AT);
    expect(isNonExpiringInstagramTokenDate(sentinel)).toBe(true);
    expect(isNonExpiringInstagramTokenDate(new Date("9000-01-01T00:00:00.000Z"))).toBe(true);
    expect(isNonExpiringInstagramTokenDate(new Date("2027-01-01T00:00:00.000Z"))).toBe(false);
  });
});

describe("splitInstagramText", () => {
  it("keeps a short reply whole", () => {
    expect(splitInstagramText("  Hello there.  ")).toEqual(["Hello there."]);
  });

  it("splits a long reply at sentence ends, within the byte limit", () => {
    const sentence = "We are open from nine to five on weekdays. ";
    const parts = splitInstagramText(sentence.repeat(40), 200);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(Buffer.byteLength(part, "utf8")).toBeLessThanOrEqual(200);
      expect(part.endsWith(".")).toBe(true);
    }
    expect(parts.join(" ")).toBe(sentence.repeat(40).trim());
  });

  it("counts multi-byte characters as bytes", () => {
    const parts = splitInstagramText("ćao ".repeat(100), 50);
    for (const part of parts) expect(Buffer.byteLength(part, "utf8")).toBeLessThanOrEqual(50);
  });
});

describe("verifyInstagramWebhookSignature", () => {
  const body = JSON.stringify({ object: "instagram", entry: [] });
  const signature = `sha256=${createHmac("sha256", "app-secret").update(body).digest("hex")}`;

  it("accepts Meta's signature of the raw body", () => {
    expect(verifyInstagramWebhookSignature(body, signature, "app-secret")).toBe(true);
  });

  it("rejects a missing, malformed or forged signature", () => {
    expect(verifyInstagramWebhookSignature(body, null, "app-secret")).toBe(false);
    expect(verifyInstagramWebhookSignature(body, "sha1=abc", "app-secret")).toBe(false);
    expect(verifyInstagramWebhookSignature(body, signature, "other-secret")).toBe(false);
    expect(verifyInstagramWebhookSignature(`${body} `, signature, "app-secret")).toBe(false);
  });
});
