import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ list: [] as Array<{ word: string; sayAs: string }>, replace: vi.fn() }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));
vi.mock("@lobbystack/domain", async () => {
  const shared = await import("@lobbystack/shared");
  class PronunciationsInvalidError extends Error {
    readonly status = 400;
    readonly code = "invalid_pronunciations";
    constructor(readonly detail: unknown) { super("That word is already on the list."); }
  }
  return {
    PronunciationsInvalidError,
    loadPronunciationsInTransaction: async () => fixture.list,
    readPronunciationsInput: (value: unknown) => {
      if (!Array.isArray(value)) throw Object.assign(new Error("pronunciations must be a list."), { status: 400, code: "invalid_request" });
      return value;
    },
    replacePronunciationsInTransaction: async (_tx: unknown, input: { pronunciations: Array<{ word: string; sayAs: string }> }) => {
      fixture.replace(input);
      const checked = shared.normalizePronunciations(input.pronunciations);
      if (!checked.ok) throw new PronunciationsInvalidError(checked.error);
      fixture.list = checked.value;
      return { pronunciations: checked.value, changed: true };
    },
  };
});

import { fakeOperator, resetFakeOperator } from "@/lib/operator-request.fake";
import { GET, PUT } from "./route";

const put = (body: unknown) => PUT(new Request("http://localhost:3000/api/pronunciations?businessId=business", { method: "PUT", body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeOperator();
  fixture.list = [];
});

describe("pronunciations API", () => {
  it("lists the business's words", async () => {
    fixture.list = [{ word: "Nguyen", sayAs: "win" }];
    const response = await GET(new Request("http://localhost:3000/api/pronunciations?businessId=business"));
    await expect(response.json()).resolves.toEqual({ pronunciations: [{ word: "Nguyen", sayAs: "win" }] });
  });

  it("replaces the list as an owner or admin", async () => {
    const response = await put({ pronunciations: [{ word: " Nguyen ", sayAs: "win" }] });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ pronunciations: [{ word: "Nguyen", sayAs: "win" }] });
    expect(fakeOperator.transactions).toEqual([{ minimumRole: "business_admin" }]);
  });

  it("names the entry and the problem of a list it can't save", async () => {
    const response = await put({ pronunciations: [{ word: "Kyiv", sayAs: "KEE-iv" }, { word: "kyiv", sayAs: "x" }] });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "That word is already on the list.", code: "invalid_pronunciations", index: 1, field: "word", problem: "duplicate" });
    expect(fixture.list).toEqual([]);
  });

  it("refuses a body without a list", async () => {
    expect((await put({ pronunciations: "Nguyen" })).status).toBe(400);
    expect(fixture.replace).not.toHaveBeenCalled();
  });

  it("refuses an operator below admin", async () => {
    fakeOperator.denied = Object.assign(new Error("Forbidden"), { status: 403 });
    expect((await put({ pronunciations: [] })).status).toBe(403);
  });
});
