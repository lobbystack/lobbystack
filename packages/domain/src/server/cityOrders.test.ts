import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ withBusinessTransaction: vi.fn(), countsForPartner: vi.fn(async () => false) }));

vi.mock("@lobbystack/db", async (original) => ({
  ...(await original<typeof import("@lobbystack/db")>()),
  withBusinessTransaction: mocks.withBusinessTransaction,
}));
vi.mock("../authz", () => ({ requireBusinessAdmin: vi.fn() }));
vi.mock("./partnerNumbers", async (original) => ({
  ...(await original<typeof import("./partnerNumbers")>()),
  numberCountsForPartnerInTransaction: mocks.countsForPartner,
}));

import { checkCityOrder, numberOrdersPerDay, orderAssignedNumberClaim, STAND_IN_E164, type AssignedNumber, type AssignedNumberProvider } from "./phoneNumbers";

// The cases the database decides, such as a claim in flight or a released number given out again, are in
// cityOrders.integration.test.ts. These cover the order of the steps and what reaches the carrier.

const context = { db: {} as never };
const input = { userId: "user-1", businessId: "business-1", idempotencyKey: "key-1", countryCode: "RS", kind: "local" as const };
const assigned: AssignedNumber = { carrier: "zadarma", providerPhoneId: "381210000002", e164: "+381210000002" };
const idle: AssignedNumber = { carrier: "zadarma", providerPhoneId: "381210000001", e164: "+381210000001" };

function provider(overrides: Partial<AssignedNumberProvider> = {}) {
  return {
    assignsOnOrder: () => true,
    listCities: vi.fn(async () => ["Beograd", "Novi Sad"]),
    listReusable: vi.fn(async () => [] as AssignedNumber[]),
    take: vi.fn(async () => undefined),
    order: vi.fn(async () => assigned),
    release: vi.fn(async () => undefined),
    ...overrides,
  } as AssignedNumberProvider & { [K in "listCities" | "listReusable" | "take" | "order" | "release"]: ReturnType<typeof vi.fn> };
}

/**
 * The order's transaction. `execute` answers the raw queries by what they call: the claim lock, who holds a number,
 * and the daily cap. `transaction` is the savepoint the stand-in claim runs in.
 */
function transaction(options: { earlier?: string; holders?: Record<string, string | null>; slot?: boolean } = {}) {
  const queries: string[] = [];
  const tx = {
    queries,
    select: () => {
      const node: Record<string, unknown> = {};
      for (const method of ["from", "where", "limit"]) node[method] = () => node;
      node.then = (resolve: (rows: unknown[]) => unknown) => Promise.resolve(options.earlier ? [{ id: options.earlier }] : []).then(resolve);
      return node;
    },
    execute: vi.fn(async (query: unknown) => {
      const text = JSON.stringify(query);
      if (text.includes("pg_advisory_xact_lock")) { queries.push(text.includes("number-orders-by-city") ? "city lock" : "lock"); return { rows: [] }; }
      if (text.includes("city_order_number_free")) {
        // A number is free when no business holds it or has a claim in flight for it.
        const e164 = Object.keys(options.holders ?? {}).find((number) => text.includes(number));
        queries.push(`free? ${e164}`);
        return { rows: [{ free: !e164 || !options.holders![e164] }] };
      }
      if (text.includes("reserve_number_order_slot")) { queries.push("slot"); return { rows: [{ allowed: options.slot ?? true }] }; }
      throw new Error(`unexpected query ${text}`);
    }),
    transaction: async (run: (savepoint: unknown) => Promise<unknown>) => { queries.push("savepoint"); return await run(tx); },
  };
  mocks.withBusinessTransaction.mockImplementation(async (_db: unknown, _scope: unknown, callback: (value: unknown) => unknown) => await callback(tx));
  return tx;
}

/** Steps whose claim records each number it was run with, and answers with a claim id. */
function steps(claim: (number: AssignedNumber) => string | Promise<string> = () => "claim-1") {
  const claimed: string[] = [];
  return {
    claimed,
    checks: vi.fn(async () => "Novi Sad"),
    claim: vi.fn(async (_tx: unknown, number: AssignedNumber) => { claimed.push(number.e164); return await claim(number); }),
  };
}

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("orderAssignedNumberClaim", () => {
  it("takes the claim lock, runs the checks and the claim for a stand-in, then orders and claims the real number", async () => {
    const tx = transaction();
    const carrier = provider();
    const run = steps();
    expect(await orderAssignedNumberClaim(context, input, carrier, run)).toBe("claim-1");
    expect(tx.queries).toEqual(["lock", "savepoint", "city lock", "slot"]);
    expect(run.checks).toHaveBeenCalledOnce();
    expect(run.claimed).toEqual([STAND_IN_E164, "+381210000002"]);
    expect(carrier.order).toHaveBeenCalledWith({ countryCode: "RS", kind: "local", city: "Novi Sad", label: "LobbyStack business-1" });
    expect(carrier.release).not.toHaveBeenCalled();
  });

  it("returns the claim it already made for the key, and runs nothing else", async () => {
    transaction({ earlier: "claim-0" });
    const carrier = provider();
    const run = steps();
    expect(await orderAssignedNumberClaim(context, input, carrier, run)).toBe("claim-0");
    expect(run.checks).not.toHaveBeenCalled();
    expect(carrier.order).not.toHaveBeenCalled();
  });

  it("orders nothing when the stand-in's claim is refused", async () => {
    transaction();
    const carrier = provider();
    const run = steps((number) => { if (number.e164 === STAND_IN_E164) throw Object.assign(new Error("number_claim_in_progress"), { code: "P0001" }); return "claim-1"; });
    await expect(orderAssignedNumberClaim(context, input, carrier, run)).rejects.toMatchObject({ code: "number_claim_in_progress" });
    expect(carrier.listReusable).not.toHaveBeenCalled();
    expect(carrier.order).not.toHaveBeenCalled();
  });

  it("gives out the first held number no business uses, and buys nothing", async () => {
    const second = { ...idle, providerPhoneId: "381210000009", e164: "+381210000009" };
    const tx = transaction({ holders: { [idle.e164]: "business-2", [second.e164]: null } });
    const carrier = provider({ listReusable: vi.fn(async () => [idle, second]) });
    const run = steps();
    expect(await orderAssignedNumberClaim(context, input, carrier, run)).toBe("claim-1");
    expect(carrier.listReusable).toHaveBeenCalledWith({ countryCode: "RS", kind: "local", city: "Novi Sad" });
    // The city-order lock is taken before the held numbers are listed, so another order can't pick the same one.
    expect(tx.queries.slice(0, 3)).toEqual(["lock", "savepoint", "city lock"]);
    expect(carrier.take).toHaveBeenCalledWith(second);
    expect(carrier.order).not.toHaveBeenCalled();
    // A held number doesn't count against the day's cap.
    expect(tx.queries).not.toContain("slot");
    expect(run.claimed.at(-1)).toBe("+381210000009");
  });

  it("refuses an order past the day's cap without calling the carrier, and says why only in the log", async () => {
    transaction({ slot: false });
    const carrier = provider();
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = await orderAssignedNumberClaim(context, input, carrier, steps()).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 503, code: "number_carrier_unavailable" });
    expect(String((error as Error).message)).not.toMatch(/cap|limit|day/i);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("daily_cap_reached"));
    expect(carrier.order).not.toHaveBeenCalled();
  });

  it("orders nothing when it can't tell what the account holds", async () => {
    transaction();
    const carrier = provider({ listReusable: vi.fn(async () => { throw new Error("carrier down"); }) });
    await expect(orderAssignedNumberClaim(context, input, carrier, steps())).rejects.toThrow("carrier down");
    expect(carrier.order).not.toHaveBeenCalled();
  });

  it("releases the number when the real claim is refused, and still reports the refusal when the release fails", async () => {
    transaction();
    const carrier = provider();
    const refuseReal = () => steps((number) => { if (number.e164 !== STAND_IN_E164) throw new Error("claim refused"); return "claim-1"; });
    await expect(orderAssignedNumberClaim(context, input, carrier, refuseReal())).rejects.toThrow("claim refused");
    expect(carrier.release).toHaveBeenCalledWith(assigned);

    transaction({ holders: { [idle.e164]: null } });
    const failing = provider({ listReusable: vi.fn(async () => [idle]), release: vi.fn(async () => { throw new Error("release failed"); }) });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(orderAssignedNumberClaim(context, input, failing, refuseReal())).rejects.toThrow("claim refused");
    expect(failing.release).toHaveBeenCalledWith(idle);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("numbers.city_order_release_failed"));
  });
});

describe("checkCityOrder", () => {
  const tx = {} as never;
  const order = { businessId: "business-1", countryCode: "RS", kind: "local" as const };
  beforeEach(() => {
    vi.stubEnv("TELEPHONY_NUMBERS", "RS:zadarma");
    vi.stubEnv("ZADARMA_DOCUMENTS_GROUP_ID", "5");
  });

  it("returns the city as the carrier lists it, matched exactly", async () => {
    expect(await checkCityOrder(tx, { ...order, city: " Novi Sad " }, provider())).toBe("Novi Sad");
    for (const city of ["Novi", "novi sad", "Sad"]) {
      await expect(checkCityOrder(tx, { ...order, city }, provider())).rejects.toMatchObject({ status: 400, code: "city_unknown" });
    }
  });

  it("refuses a country whose numbers come from a list, or an order without a city", async () => {
    await expect(checkCityOrder(tx, { ...order, city: "Novi Sad" }, provider({ assignsOnOrder: () => false }))).rejects.toMatchObject({ status: 400, code: "city_order_unsupported" });
    await expect(checkCityOrder(tx, { ...order, city: " " }, provider())).rejects.toMatchObject({ status: 400, code: "city_required" });
  });

  it("refuses a partner's business whose numbers count against its tier, with a neutral code", async () => {
    mocks.countsForPartner.mockResolvedValueOnce(true);
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(checkCityOrder(tx, { ...order, city: "Novi Sad" }, provider())).rejects.toMatchObject({ code: "number_country_unavailable" });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("partner_cost_unpriced"));
  });
});

describe("numberOrdersPerDay", () => {
  it("reads NUMBER_ORDERS_PER_DAY, and falls back to 10 for a missing or unusable value", () => {
    expect(numberOrdersPerDay({})).toBe(10);
    expect(numberOrdersPerDay({ NUMBER_ORDERS_PER_DAY: "25" })).toBe(25);
    expect(numberOrdersPerDay({ NUMBER_ORDERS_PER_DAY: "0" })).toBe(0);
    for (const value of ["-1", "2.5", "lots"]) expect(numberOrdersPerDay({ NUMBER_ORDERS_PER_DAY: value })).toBe(10);
  });
});
