import { beforeEach, describe, expect, it, vi } from "vitest";

import type { NumberInventory, OwnedNumberList } from "@lobbystack/providers/telephony/types";

type Row = { phoneNumberId: string; providerPhoneId: string | null; e164: string; reclaimReason: string | null; updatedAt: Date };

const mocks = vi.hoisted(() => ({
  rows: new Map<string, Row[]>(),
  markNumberMissingAtCarrier: vi.fn(async (_context: unknown, _input: unknown) => true),
}));

// Each business's numbers, as the worker reads them in that business.
vi.mock("@lobbystack/db", async (original) => ({
  ...await original<typeof import("@lobbystack/db")>(),
  withBusinessTransaction: async (_db: unknown, scope: { businessId: string }, run: (tx: unknown) => unknown) => await run({
    select: () => ({ from: () => ({ where: async () => mocks.rows.get(scope.businessId) ?? [] }) }),
  }),
}));
vi.mock("./carrierMissingNumber", async (original) => ({
  ...await original<typeof import("./carrierMissingNumber")>(),
  markNumberMissingAtCarrier: mocks.markNumberMissingAtCarrier,
}));

import { reconcileCarrierNumbers } from "./carrierNumberReconciliation";

const now = new Date("2026-12-05T12:00:00Z");
const longAgo = new Date("2026-11-01T00:00:00Z");
const context = { db: {} as never };

const row = (phoneNumberId: string, providerPhoneId: string, reclaimReason: string | null, fields: Partial<Row> = {}): Row => ({ phoneNumberId, providerPhoneId, e164: `+1416555${phoneNumberId.padStart(4, "0").slice(-4)}`, reclaimReason, updatedAt: longAgo, ...fields });

/** A carrier account that answers its account check and lists these ids. */
function inventory(ids: string[], options: { reportedTotal?: number | null; confirm?: Error; list?: Error } = {}) {
  const list: OwnedNumberList = { numbers: ids.map((providerPhoneId, index) => ({ providerPhoneId, e164: `+1212555${String(index).padStart(4, "0")}` })), reportedTotal: options.reportedTotal === undefined ? ids.length : options.reportedTotal };
  return {
    confirmAccount: vi.fn(async () => { if (options.confirm) throw options.confirm; }),
    listOwnedPhoneNumbers: vi.fn(async () => { if (options.list) throw options.list; return list; }),
  } satisfies Pick<NumberInventory, "confirmAccount" | "listOwnedPhoneNumbers">;
}

const run = (carrierInventory: ReturnType<typeof inventory>, extra: { sharedSender?: string } = {}) => reconcileCarrierNumbers(context, { carrier: "twilio", inventory: carrierInventory, listBusinesses: async () => [...mocks.rows.keys()], now: () => now, ...extra });

beforeEach(() => {
  mocks.rows.clear();
  mocks.markNumberMissingAtCarrier.mockReset();
  mocks.markNumberMissingAtCarrier.mockResolvedValue(true);
});

describe("reconcileCarrierNumbers", () => {
  it("marks released the trial and ended-plan numbers the carrier no longer lists, and reports the paying ones", async () => {
    mocks.rows.set("biz-a", [row("1", "PN_kept", "trial"), row("2", "PN_gone_trial", "trial")]);
    mocks.rows.set("biz-b", [row("3", "PN_gone_ended", "subscription_ended"), row("4", "PN_gone_paid", null), row("5", "PN_gone_replaced", "replacement")]);

    const result = await run(inventory(["PN_kept", "PN_other"]));

    expect(result).toEqual({ carrier: "twilio", skipped: null, listed: 2, held: 5, markedMissing: 2, reportedNotChanged: 2, unchanged: [{ businessId: "biz-b", phoneNumberId: "4" }, { businessId: "biz-b", phoneNumberId: "5" }] });
    const settledBefore = new Date(now.getTime() - 10 * 60_000);
    expect(mocks.markNumberMissingAtCarrier.mock.calls.map((call) => call[1])).toEqual([
      { businessId: "biz-a", phoneNumberId: "2", carrier: "twilio", job: "reconcile", expect: { providerPhoneId: "PN_gone_trial", unchangedSince: settledBefore } },
      { businessId: "biz-b", phoneNumberId: "3", carrier: "twilio", job: "reconcile", expect: { providerPhoneId: "PN_gone_ended", unchangedSince: settledBefore } },
    ]);
  });

  it("reports a trial that converted while the run went on, and leaves it", async () => {
    mocks.rows.set("biz-a", [row("1", "PN_kept", null), row("2", "PN_converted", "trial")]);
    // Under the row lock, the trial's reason is gone.
    mocks.markNumberMissingAtCarrier.mockResolvedValue(false);

    const result = await run(inventory(["PN_kept"]));

    expect(result).toMatchObject({ skipped: null, markedMissing: 0, reportedNotChanged: 1, unchanged: [{ businessId: "biz-a", phoneNumberId: "2" }] });
  });

  it("matches on the carrier's id, never the E.164", async () => {
    // The same E.164 came back on a new id after a release, so the old id is still missing.
    mocks.rows.set("biz-a", [row("1", "PN_kept", null), row("2", "PN_old", "trial", { e164: "+12125550000" })]);
    const result = await run(inventory(["PN_kept", "PN_new"]));
    expect(result.markedMissing).toBe(1);
    expect(mocks.markNumberMissingAtCarrier).toHaveBeenCalledWith(context, expect.objectContaining({ phoneNumberId: "2" }));
  });

  it("leaves out the shared sender, listed or not", async () => {
    mocks.rows.set("biz-a", [row("1", "PN_kept", null), row("2", "PN_sender", "subscription_ended", { e164: "+15145550000" })]);
    const result = await run(inventory(["PN_kept"]), { sharedSender: "+15145550000" });
    expect(result).toMatchObject({ skipped: null, held: 1, markedMissing: 0, reportedNotChanged: 0 });
    expect(mocks.markNumberMissingAtCarrier).not.toHaveBeenCalled();
  });

  it("waits a run for a number changed in the last ten minutes", async () => {
    mocks.rows.set("biz-a", [row("1", "PN_kept", null), row("2", "PN_new", "trial", { updatedAt: new Date(now.getTime() - 5 * 60_000) })]);
    const result = await run(inventory(["PN_kept"]));
    expect(result).toMatchObject({ skipped: null, held: 2, markedMissing: 0, reportedNotChanged: 0 });
    expect(mocks.markNumberMissingAtCarrier).not.toHaveBeenCalled();
  });

  it("changes nothing when the account check fails, and never lists", async () => {
    mocks.rows.set("biz-a", [row("1", "PN_gone", "trial")]);
    const carrier = inventory([], { confirm: new Error("The requested resource was not found") });
    expect(await run(carrier)).toMatchObject({ skipped: "account_unconfirmed", error: "The requested resource was not found", markedMissing: 0 });
    expect(carrier.listOwnedPhoneNumbers).not.toHaveBeenCalled();
    expect(mocks.markNumberMissingAtCarrier).not.toHaveBeenCalled();
  });

  it("changes nothing when the list fails", async () => {
    mocks.rows.set("biz-a", [row("1", "PN_gone", "trial")]);
    expect(await run(inventory([], { list: new Error("Telnyx answered 12 numbers on page 1 of 3, short of 250.") }))).toMatchObject({ skipped: "list_failed", markedMissing: 0 });
    expect(mocks.markNumberMissingAtCarrier).not.toHaveBeenCalled();
  });

  it("changes nothing when the list doesn't match the carrier's total", async () => {
    mocks.rows.set("biz-a", [row("1", "PN_kept", null), row("2", "PN_gone", "trial")]);
    expect(await run(inventory(["PN_kept"], { reportedTotal: 2 }))).toMatchObject({ skipped: "count_mismatch", listed: 1, markedMissing: 0 });
    expect(mocks.markNumberMissingAtCarrier).not.toHaveBeenCalled();
  });

  it("changes nothing when none of our numbers is in the list", async () => {
    // Another account's list, or an empty one, shares no number with ours.
    mocks.rows.set("biz-a", [row("1", "PN_a", "trial"), row("2", "PN_b", "subscription_ended")]);
    expect(await run(inventory(["PN_elsewhere"]))).toMatchObject({ skipped: "no_overlap", listed: 1, held: 2, markedMissing: 0 });
    expect(await run(inventory([]))).toMatchObject({ skipped: "no_overlap", listed: 0, held: 2, markedMissing: 0 });
    expect(mocks.markNumberMissingAtCarrier).not.toHaveBeenCalled();
  });

  it("skips a carrier that holds none of our numbers", async () => {
    expect(await run(inventory(["PN_a"]))).toMatchObject({ skipped: "nothing_held", held: 0 });
  });
});
