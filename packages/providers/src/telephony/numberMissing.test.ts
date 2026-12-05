import { describe, expect, it, vi } from "vitest";

import { CARRIER_ACCOUNT_CONFIRMATION_TTL_MS, guardNumberMissing } from "./numberMissing";
import { CarrierNumberMissingError } from "./types";

const gone = async () => { throw new CarrierNumberMissingError("twilio", "PN1"); };

describe("guardNumberMissing", () => {
  it("passes results and other errors through without checking the account", async () => {
    const confirm = vi.fn(async () => undefined);
    const guard = guardNumberMissing("twilio", { resource: "the trunk", confirm });
    await expect(guard(async () => "routed")).resolves.toBe("routed");
    await expect(guard(async () => { throw new Error("Twilio is unavailable."); })).rejects.toThrow("Twilio is unavailable.");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("checks the account again once the confirmation is old", async () => {
    let now = 0;
    const confirm = vi.fn(async () => undefined);
    const guard = guardNumberMissing("twilio", { resource: "the trunk", confirm }, { now: () => now });
    await expect(guard(gone)).rejects.toBeInstanceOf(CarrierNumberMissingError);
    now = CARRIER_ACCOUNT_CONFIRMATION_TTL_MS - 1;
    await expect(guard(gone)).rejects.toBeInstanceOf(CarrierNumberMissingError);
    expect(confirm).toHaveBeenCalledTimes(1);
    now = CARRIER_ACCOUNT_CONFIRMATION_TTL_MS;
    confirm.mockRejectedValueOnce(new Error("Authenticate"));
    await expect(guard(gone)).rejects.toMatchObject({ name: "CarrierAccountUnconfirmedError", message: expect.stringContaining("the trunk didn't answer"), cause: expect.objectContaining({ message: "Authenticate" }) });
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});
