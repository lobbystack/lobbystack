import { afterEach, describe, expect, it, vi } from "vitest";

import { createCalendarOAuthState } from "./google-calendar-oauth";
import { createInstagramOAuthState, instagramProvider, verifyInstagramOAuthState } from "./instagram-oauth";
import { signOAuthPayload } from "./signed-oauth-state";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Instagram OAuth state", () => {
  it("round-trips the signed user and business", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "oauth-test-secret");
    const state = createInstagramOAuthState({ userId: "user-1", businessId: "business-1" });
    expect(verifyInstagramOAuthState(state)).toMatchObject({ userId: "user-1", businessId: "business-1" });
  });

  it("names the partner's host a connection started on, and only an origin", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "oauth-test-secret");
    expect(verifyInstagramOAuthState(createInstagramOAuthState({ userId: "user-1", businessId: "business-1", origin: "http://acme.partners.localhost:3000" }))).toMatchObject({ origin: "http://acme.partners.localhost:3000" });
    expect(verifyInstagramOAuthState(createInstagramOAuthState({ userId: "user-1", businessId: "business-1", origin: null }))).not.toHaveProperty("origin");
    const state = signOAuthPayload("instagram:state", { userId: "user-1", businessId: "business-1", origin: "https://app.acme.example/integrations", issuedAt: Date.now(), nonce: "2f0c1d2e-3f40-4a51-8b62-7c83d94ea5b6" }, "unconfigured");
    expect(verifyInstagramOAuthState(state)).toBeNull();
  });

  it("carries the agent a connection started from, and reads a state without one as before agents", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "oauth-test-secret");
    const agentId = "00000000-0000-4000-8000-0000000000aa";
    expect(verifyInstagramOAuthState(createInstagramOAuthState({ userId: "user-1", businessId: "business-1", agentId }))).toMatchObject({ agentId });
    expect(verifyInstagramOAuthState(createInstagramOAuthState({ userId: "user-1", businessId: "business-1" }))).not.toHaveProperty("agentId");
    const state = signOAuthPayload("instagram:state", { userId: "user-1", businessId: "business-1", agentId: "evening", issuedAt: Date.now(), nonce: "2f0c1d2e-3f40-4a51-8b62-7c83d94ea5b6" }, "unconfigured");
    expect(verifyInstagramOAuthState(state)).toBeNull();
  });

  it("rejects a tampered state, or one signed with another secret", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "oauth-test-secret");
    const state = createInstagramOAuthState({ userId: "user-1", businessId: "business-1" });
    expect(verifyInstagramOAuthState(`${state}x`)).toBeNull();
    expect(verifyInstagramOAuthState(`${state}.extra`)).toBeNull();
    vi.stubEnv("BETTER_AUTH_SECRET", "other-secret");
    expect(verifyInstagramOAuthState(state)).toBeNull();
  });

  it("rejects a Google Calendar state", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "oauth-test-secret");
    expect(verifyInstagramOAuthState(createCalendarOAuthState({ userId: "user-1", businessId: "business-1" }))).toBeNull();
  });

  it("rejects a state older than ten minutes", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "oauth-test-secret");
    vi.useFakeTimers({ now: new Date("2026-10-24T12:00:00Z") });
    const state = createInstagramOAuthState({ userId: "user-1", businessId: "business-1" });
    vi.setSystemTime(new Date("2026-10-24T12:10:01Z"));
    expect(verifyInstagramOAuthState(state)).toBeNull();
  });
});

describe("instagramProvider", () => {
  it("activates Meta Unified Login when INSTAGRAM_LOGIN_CONFIG_ID is set", () => {
    vi.stubEnv("INSTAGRAM_APP_ID", "meta-app");
    vi.stubEnv("INSTAGRAM_APP_SECRET", "meta-secret");
    vi.stubEnv("INSTAGRAM_REDIRECT_URI", "https://app.example.test/api/integrations/instagram/callback");
    vi.stubEnv("INSTAGRAM_LOGIN_CONFIG_ID", "cfg-999");

    const provider = instagramProvider();
    expect(provider.isUnifiedLogin).toBe(true);
    const url = new URL(provider.buildAuthorizationUrl({ state: "s1" }));
    expect(url.origin + url.pathname).toBe("https://www.facebook.com/v26.0/dialog/oauth");
    expect(url.searchParams.get("config_id")).toBe("cfg-999");
  });

  it("stays on legacy Instagram Login when INSTAGRAM_LOGIN_CONFIG_ID is unset or blank", () => {
    vi.stubEnv("INSTAGRAM_APP_ID", "ig-app");
    vi.stubEnv("INSTAGRAM_APP_SECRET", "ig-secret");
    vi.stubEnv("INSTAGRAM_REDIRECT_URI", "https://app.example.test/api/integrations/instagram/callback");
    vi.stubEnv("INSTAGRAM_LOGIN_CONFIG_ID", "  ");

    const provider = instagramProvider();
    expect(provider.isUnifiedLogin).toBe(false);
    const url = new URL(provider.buildAuthorizationUrl({ state: "s1" }));
    expect(url.origin + url.pathname).toBe("https://www.instagram.com/oauth/authorize");
  });
});
