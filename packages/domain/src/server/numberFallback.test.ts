import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  withBusinessTransaction: vi.fn(),
  recordProductEventInTransaction: vi.fn(),
}));

vi.mock("@lobbystack/db", async (original) => ({ ...(await original<typeof import("@lobbystack/db")>()), withBusinessTransaction: mocks.withBusinessTransaction }));
vi.mock("./productEvents", () => ({ recordProductEventInTransaction: mocks.recordProductEventInTransaction }));

import { resolveNumberFallback, resolveRefusedCallForward } from "./numberTrials";

const context = { db: {} as never };
const businessId = "business-1";
const line = "+14165550100";
const owner = "+14165550188";

/** A worker transaction: the number's row, then the answers to the transfer rules' reads in order. The owner's verified phone is `owner`. */
function useTransaction(number: { trialStatus: string | null; trialPhone: string | null; transferNumber: string | null }, ...reads: unknown[][]) {
  const chain = (rows: unknown[]) => {
    const node: Record<string, unknown> = {};
    for (const method of ["from", "leftJoin", "where"]) node[method] = () => node;
    node.limit = async () => rows;
    return node;
  };
  const answers: unknown[][] = [[number], ...reads];
  const tx = { select: () => chain(answers.shift() ?? []), execute: async () => ({ rows: [{ phone: owner }] }) };
  mocks.withBusinessTransaction.mockImplementation(async (_db: unknown, _scope: unknown, work: (tx: unknown) => unknown) => await work(tx));
}

beforeEach(() => vi.clearAllMocks());

describe("resolveNumberFallback", () => {
  it("records voice.call_forwarded when a carrier's call is forwarded, without the number", async () => {
    useTransaction({ trialStatus: null, trialPhone: null, transferNumber: "+14165550177" });
    await expect(resolveRefusedCallForward(context, { businessId, e164: line, provider: "twilio" })).resolves.toBe("+14165550177");
    expect(mocks.recordProductEventInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      name: "voice.call_forwarded",
      businessId,
      distinctId: "system:business:business-1",
      properties: { provider: "twilio", destination: "transfer_number", trial: false },
    }));
  });

  it("records nothing when the worker reads the forward a carrier stores", async () => {
    useTransaction({ trialStatus: null, trialPhone: null, transferNumber: "+14165550177" });
    await expect(resolveNumberFallback(context, { businessId, e164: line })).resolves.toEqual({ action: "forward", to: "+14165550177" });
    expect(mocks.recordProductEventInTransaction).not.toHaveBeenCalled();
  });

  it("skips a premium-rate transfer number for the owner's verified phone", async () => {
    useTransaction({ trialStatus: null, trialPhone: null, transferNumber: "+449098790000" });
    await expect(resolveRefusedCallForward(context, { businessId, e164: line, provider: "telnyx" })).resolves.toBe(owner);
    expect(mocks.recordProductEventInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ properties: { provider: "telnyx", destination: "owner_phone", trial: false } }));
  });

  it("during a trial without a verified mobile, won't forward abroad", async () => {
    // The trial, no verification of the London number, then the trial again for the owner's phone.
    useTransaction({ trialStatus: "active", trialPhone: null, transferNumber: "+442079460000" }, [{ verifiedPhone: null }], [], [{ verifiedPhone: null }]);
    await expect(resolveRefusedCallForward(context, { businessId, e164: line, provider: "twilio" })).resolves.toBe(owner);
    expect(mocks.recordProductEventInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ properties: { provider: "twilio", destination: "owner_phone", trial: true } }));
  });

  it("refuses to forward to the line that forwarded the call here, and records nothing", async () => {
    useTransaction({ trialStatus: null, trialPhone: null, transferNumber: "+14165550177" });
    await expect(resolveRefusedCallForward(context, { businessId, e164: line, forwardedFrom: "+14165550177", provider: "twilio" })).resolves.toBeNull();
    expect(mocks.recordProductEventInTransaction).not.toHaveBeenCalled();
  });
});
