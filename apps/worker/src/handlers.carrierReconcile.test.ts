import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JobEnvelope } from "@lobbystack/contracts";
import { listAllBusinessIds, reconcileCarrierNumbers, type CarrierReconciliation } from "@lobbystack/domain";
import type { CarrierAdapters, CarrierId, NumberInventory } from "@lobbystack/providers/telephony/types";

vi.mock("@lobbystack/domain", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/domain")>(),
  reconcileCarrierNumbers: vi.fn(),
  listAllBusinessIds: vi.fn(async () => ["biz-a"]),
}));

import { handleJob } from "./handlers";

const job: JobEnvelope = { jobId: randomUUID(), type: "phoneNumber.reconcileCarrier", queue: "maintenance", businessId: null, payload: {}, trace: {}, idempotencyKey: "carrier-number-reconcile", scheduled: true, recurring: true };
const domain = { db: {} as never };
const dispatcher = {} as never;
const run = (carrier: CarrierId, fields: Partial<CarrierReconciliation> = {}): CarrierReconciliation => ({ carrier, skipped: null, listed: 4, held: 3, markedMissing: 0, reportedNotChanged: 0, unchanged: [], ...fields });
const adapters = (carrier: CarrierId, withInventory = true) => ({ carrier, ...(withInventory ? { inventory: { carrier } as unknown as NumberInventory } : {}) }) as CarrierAdapters;
const telephony = (carriers: Partial<Record<CarrierId, CarrierAdapters>>) => ({ carriers, forNumber: () => undefined }) as never;

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("phoneNumber.reconcileCarrier", () => {
  it("skips without the dispatcher to list businesses, or without carriers", async () => {
    await expect(handleJob(job, { domain, telephony: telephony({ twilio: adapters("twilio") }) })).resolves.toEqual({ status: "skipped" });
    await expect(handleJob(job, { domain, dispatcher })).resolves.toEqual({ status: "skipped" });
    expect(reconcileCarrierNumbers).not.toHaveBeenCalled();
  });

  it("reconciles each carrier that sells numbers here, and leaves out the shared sender", async () => {
    vi.stubEnv("TELEPHONY_ALERT_SMS_FROM", "+15145550000");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(reconcileCarrierNumbers).mockImplementation(async (_context, input) => (input.carrier === "twilio" ? run("twilio", { markedMissing: 2 }) : run("telnyx", { skipped: "no_overlap" })));
    const carriers = { twilio: adapters("twilio"), telnyx: adapters("telnyx") };

    await expect(handleJob(job, { domain, dispatcher, telephony: telephony(carriers) })).resolves.toEqual({ status: "completed", entityId: "twilio:2,telnyx:no_overlap" });
    expect(vi.mocked(reconcileCarrierNumbers).mock.calls.map(([, input]) => [input.carrier, input.inventory, input.sharedSender])).toEqual([
      ["twilio", carriers.twilio.inventory, "+15145550000"],
      ["telnyx", carriers.telnyx.inventory, "+15145550000"],
    ]);
    // The businesses come from the dispatcher.
    await expect(vi.mocked(reconcileCarrierNumbers).mock.calls[0]![1].listBusinesses()).resolves.toEqual(["biz-a"]);
    expect(listAllBusinessIds).toHaveBeenCalledWith(dispatcher);
  });

  it("logs the rows it left alone by id only, and skips a carrier without number credentials", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(reconcileCarrierNumbers).mockResolvedValue(run("twilio", { reportedNotChanged: 1, unchanged: [{ businessId: "biz-a", phoneNumberId: "pn-row" }] }));

    await expect(handleJob(job, { domain, dispatcher, telephony: telephony({ twilio: adapters("twilio"), telnyx: adapters("telnyx", false) }) })).resolves.toEqual({ status: "skipped", entityId: "twilio:0" });
    expect(reconcileCarrierNumbers).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({ event: "ops.carrier_reconciliation", carrier: "twilio", skipped: null, listed: 4, held: 3, markedMissing: 0, reportedNotChanged: 1, unchanged: [{ businessId: "biz-a", phoneNumberId: "pn-row" }] });
  });
});
