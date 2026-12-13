import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const telephony = vi.hoisted(() => ({ configured: vi.fn(() => false), assigns: vi.fn((_country: string) => false) }));
vi.mock("@/lib/telephony", () => ({ numbersConfigured: telephony.configured, getTelephony: () => ({ assignedNumbers: { assignsOnOrder: telephony.assigns } }) }));
const domain = vi.hoisted(() => ({ partnerNumberAvailabilityInTransaction: vi.fn(), verifiedPhone: vi.fn(), schedulePhoneNumberRelease: vi.fn(), extraNumberAvailabilityInTransaction: vi.fn(), extraNumberPricesInTransaction: vi.fn(), dashboardNumberCountriesInTransaction: vi.fn() }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));
vi.mock("@lobbystack/domain", async (original) => ({ ...await original<typeof import("@lobbystack/domain")>(), ...domain }));

import { businesses, onboardingNumberClaimEvents, phoneNumbers } from "@lobbystack/db";
import { fakeOperator, resetFakeOperator } from "@/lib/operator-request.fake";
import { GET } from "./route";

const AGENT = "00000000-0000-4000-8000-0000000000aa";
const number = { id: "00000000-0000-4000-8000-000000000001", e164: "+15145550111", agentId: AGENT, voiceEnabled: true, smsEnabled: true, status: "active", reclaimScheduledAt: null, reclaimReason: null };

/** A query that resolves to the rows of the table it reads, whichever clauses it chains. */
function fakeTx(rows: Map<unknown, unknown[]>) {
  return {
    select: () => ({
      from: (table: unknown) => {
        const chain: Record<string, unknown> = {};
        for (const method of ["where", "orderBy", "limit"]) chain[method] = () => chain;
        chain.then = (resolve: (value: unknown[]) => unknown) => resolve(rows.get(table) ?? []);
        return chain;
      },
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeOperator();
  domain.partnerNumberAvailabilityInTransaction.mockResolvedValue(null);
  domain.extraNumberAvailabilityInTransaction.mockResolvedValue({ available: true, priced: true, refusal: null });
  domain.extraNumberPricesInTransaction.mockResolvedValue(new Map());
  domain.dashboardNumberCountriesInTransaction.mockResolvedValue(["US", "CA", "PR"]);
  fakeOperator.tx = fakeTx(new Map<unknown, unknown[]>([[businesses, [{ replacementReservedAt: null, replacementUsedAt: null }]], [onboardingNumberClaimEvents, []], [phoneNumbers, [number]]]));
});

describe("GET /api/phone-numbers", () => {
  it("names the agent each number reaches", async () => {
    const body = await (await GET(new Request("http://localhost:3000/api/phone-numbers"))).json() as { phoneNumbers: Array<{ id: string; agentId: string | null }> };
    expect(body.phoneNumbers).toEqual([expect.objectContaining({ id: number.id, agentId: AGENT })]);
  });

  it("lists the countries whose number is named when it is ordered, so the picker asks for a city there", async () => {
    vi.stubEnv("ZADARMA_DOCUMENTS_GROUP_ID", "5");
    vi.stubEnv("TELEPHONY_NUMBERS", "RS:zadarma");
    telephony.configured.mockReturnValue(true);
    telephony.assigns.mockImplementation((country: string) => country === "RS");
    const body = await (await GET(new Request("http://localhost:3000/api/phone-numbers"))).json() as { cityCountries: string[] };
    expect(body.cityCountries).toEqual(["RS"]);
    vi.unstubAllEnvs();
  });

  it("lists none when no carrier is set up", async () => {
    telephony.configured.mockReturnValue(false);
    expect((await (await GET(new Request("http://localhost:3000/api/phone-numbers"))).json() as { cityCountries: string[] }).cityCountries).toEqual([]);
  });

  it("gives each extra number its monthly price and says whether the business can buy another", async () => {
    const extra = { ...number, id: "00000000-0000-4000-8000-000000000002", e164: "+15145550112" };
    fakeOperator.tx = fakeTx(new Map<unknown, unknown[]>([[businesses, [{ replacementReservedAt: null, replacementUsedAt: null }]], [onboardingNumberClaimEvents, [{ id: "claim", status: "provisioning", purpose: "extra" }]], [phoneNumbers, [number, extra]]]));
    domain.extraNumberPricesInTransaction.mockResolvedValue(new Map([[extra.id, 115]]));
    const body = await (await GET(new Request("http://localhost:3000/api/phone-numbers"))).json() as { phoneNumbers: Array<{ id: string; monthlyPriceCents: number | null }>; extraNumbers: unknown; extraClaim: unknown };
    expect(body.phoneNumbers.map((item) => [item.id, item.monthlyPriceCents])).toEqual([[number.id, null], [extra.id, 115]]);
    expect(body.extraNumbers).toEqual({ available: true, priced: true, refusal: null, checkoutAvailable: false });
    expect(body.extraClaim).toEqual({ id: "claim", status: "provisioning", purpose: "extra" });
  });

  it("lists the countries the number picker offers this person", async () => {
    domain.dashboardNumberCountriesInTransaction.mockResolvedValue(["CA"]);
    const body = await (await GET(new Request("http://localhost:3000/api/phone-numbers"))).json() as { numberCountries: string[] };
    expect(body.numberCountries).toEqual(["CA"]);
    expect(domain.dashboardNumberCountriesInTransaction).toHaveBeenCalledWith(fakeOperator.tx, { userId: fakeOperator.userId, businessId: fakeOperator.businessId });
  });
});
