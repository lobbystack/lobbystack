import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  account: null as null | {
    id: string;
    businessId: string;
    status: string;
    encryptedAccessToken: string;
    tokenExpiresAt: Date;
    updatedAt: Date;
    username: string | null;
  },
  updated: vi.fn(),
}));

vi.mock("@lobbystack/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/db")>(),
  withBusinessTransaction: async (_db: unknown, _scope: unknown, run: (tx: unknown) => Promise<unknown>) => await run({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (state.account ? [state.account] : []),
        }),
      }),
    }),
    update: () => ({
      set: (values: unknown) => ({
        where: () => ({
          returning: async () => {
            state.updated(values);
            return [{ id: state.account?.id }];
          },
        }),
      }),
    }),
  }),
}));

import { nonExpiringInstagramTokenDate } from "@lobbystack/providers/instagram/instagram";

import { refreshInstagramTokenIfDue } from "./instagram";

const domain = { db: {} as never };

beforeEach(() => {
  vi.clearAllMocks();
  state.account = {
    id: "acc-1",
    businessId: "biz-1",
    status: "connected",
    encryptedAccessToken: "enc:suat",
    tokenExpiresAt: nonExpiringInstagramTokenDate(),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    username: "acme",
  };
});

describe("refreshInstagramTokenIfDue", () => {
  it("skips refreshing non-expiring sentinel tokens without calling refreshAccessToken", async () => {
    const refreshAccessToken = vi.fn();
    const outcome = await refreshInstagramTokenIfDue(domain, {
      businessId: "biz-1",
      now: new Date("9999-12-30T00:00:00.000Z"),
      decryptToken: (value) => value.replace(/^enc:/, ""),
      encryptToken: (value) => `enc:${value}`,
      refreshAccessToken,
    });

    expect(outcome).toBe("current");
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(state.updated).not.toHaveBeenCalled();
  });

  it("treats a null expiresIn response from refreshAccessToken as current without overwriting expiry", async () => {
    state.account!.tokenExpiresAt = new Date("2026-06-05T00:00:00.000Z");
    const refreshAccessToken = vi.fn(async (token: string) => ({ accessToken: token, expiresIn: null }));
    const outcome = await refreshInstagramTokenIfDue(domain, {
      businessId: "biz-1",
      now: new Date("2026-06-01T00:00:00.000Z"),
      decryptToken: (value) => value.replace(/^enc:/, ""),
      encryptToken: (value) => `enc:${value}`,
      refreshAccessToken,
    });

    expect(outcome).toBe("current");
    expect(refreshAccessToken).toHaveBeenCalledWith("suat");
    expect(state.updated).not.toHaveBeenCalled();
  });
});
