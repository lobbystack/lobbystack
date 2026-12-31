import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connectInstagramAccount: vi.fn(),
  requireApiSession: vi.fn(),
  verifyState: vi.fn(),
  consumeState: vi.fn(),
  routeCallback: vi.fn(),
  provider: {
    isUnifiedLogin: true,
    exchangeCode: vi.fn(),
    getAccount: vi.fn(),
    subscribeToMessages: vi.fn(),
  },
}));

vi.mock("@lobbystack/domain", () => ({
  connectInstagramAccount: mocks.connectInstagramAccount,
}));
vi.mock("@lobbystack/providers", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/providers")>(),
  SecretBox: class { encrypt(value: string) { return `enc:${value}`; } },
}));
vi.mock("@/lib/api-helpers", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api-helpers")>(),
  requireApiSession: mocks.requireApiSession,
}));
vi.mock("@/lib/domain-context", () => ({ createDomainContext: () => ({ db: "app" }) }));
vi.mock("@/lib/instagram-oauth", () => ({
  consumeInstagramOAuthState: mocks.consumeState,
  enforceInstagramOAuthRateLimits: async () => ({ allowed: true }),
  instagramProvider: () => mocks.provider,
  verifyInstagramOAuthState: mocks.verifyState,
}));
vi.mock("@/lib/oauth-callback-host", () => ({ routeOAuthCallback: mocks.routeCallback }));
vi.mock("@/lib/request-brand", () => ({ partnerRequestOrigin: () => null }));
vi.mock("@/lib/trusted-client-ip", () => ({ trustedClientIp: () => "198.51.100.1" }));

import { INSTAGRAM_NON_EXPIRING_TOKEN_EXPIRES_AT } from "@lobbystack/providers";

import { GET } from "./route";

const callbackRequest = () => new Request("https://app.example.test/api/integrations/instagram/callback?code=code-1&state=state-1");

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_BASE_URL", "https://app.example.test");
  vi.stubEnv("ENCRYPTION_KEY", "test-encryption-key");
  mocks.verifyState.mockReturnValue({ userId: "user-1", businessId: "biz-1", issuedAt: Date.now(), nonce: "nonce-1" });
  mocks.routeCallback.mockResolvedValue({ kind: "proceed" });
  mocks.requireApiSession.mockResolvedValue({ user: { id: "user-1" } });
  mocks.consumeState.mockResolvedValue(true);
  mocks.provider.isUnifiedLogin = true;
  mocks.provider.getAccount.mockResolvedValue({ instagramUserId: "17841", username: "acme" });
  mocks.provider.subscribeToMessages.mockResolvedValue(undefined);
  mocks.connectInstagramAccount.mockResolvedValue({ agentId: null });
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /api/integrations/instagram/callback", () => {
  it("accepts Unified Login instagram_manage_messages and stores the sentinel date for non-expiring SUATs", async () => {
    mocks.provider.exchangeCode.mockResolvedValue({ accessToken: "suat", expiresIn: null, permissions: ["instagram_basic", "instagram_manage_messages"] });

    const response = await GET(callbackRequest());

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://app.example.test/agents/primary/channels?instagram=success");
    expect(mocks.connectInstagramAccount).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      userId: "user-1",
      businessId: "biz-1",
      instagramUserId: "17841",
      username: "acme",
      encryptedAccessToken: "enc:suat",
      tokenExpiresAt: new Date(INSTAGRAM_NON_EXPIRING_TOKEN_EXPIRES_AT),
    }));
  });

  it("redirects with missing_permission when Unified Login lacks instagram_manage_messages", async () => {
    mocks.provider.exchangeCode.mockResolvedValue({ accessToken: "suat", expiresIn: null, permissions: ["instagram_basic"] });

    const response = await GET(callbackRequest());

    expect(response.headers.get("location")).toBe("https://app.example.test/agents/primary/channels?instagram=missing_permission");
    expect(mocks.connectInstagramAccount).not.toHaveBeenCalled();
  });

  it("redirects with missing_permission when Unified Login grants no permissions at all", async () => {
    mocks.provider.exchangeCode.mockResolvedValue({ accessToken: "suat", expiresIn: null, permissions: [] });

    const response = await GET(callbackRequest());

    expect(response.headers.get("location")).toBe("https://app.example.test/agents/primary/channels?instagram=missing_permission");
    expect(mocks.connectInstagramAccount).not.toHaveBeenCalled();
  });

  it("keeps legacy instagram_business_manage_messages and numeric expiresIn working", async () => {
    mocks.provider.isUnifiedLogin = false;
    mocks.provider.exchangeCode.mockResolvedValue({ accessToken: "legacy", expiresIn: 5_184_000, permissions: ["instagram_business_basic", "instagram_business_manage_messages"] });
    const before = Date.now();

    const response = await GET(callbackRequest());

    expect(response.headers.get("location")).toBe("https://app.example.test/agents/primary/channels?instagram=success");
    const call = mocks.connectInstagramAccount.mock.calls[0]![1] as { tokenExpiresAt: Date };
    expect(call.tokenExpiresAt.getTime()).toBeGreaterThanOrEqual(before + 5_183_000 * 1000);
    expect(call.tokenExpiresAt.getTime()).toBeLessThan(Date.UTC(9000, 0, 1));
  });
});
