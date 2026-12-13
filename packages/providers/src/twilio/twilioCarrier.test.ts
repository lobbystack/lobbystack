import { describe, expect, it, vi } from "vitest";

import { CarrierNumberMissingError } from "../telephony/types";
import { createTwilioAlertSms, createTwilioCarrier, twilioStatusCallbackUrl } from "./twilioCarrier";
import type { TwilioCallLeg, TwilioProvider } from "./twilioProvider";

function fakeTwilio() {
  return {
    purchasePhoneNumber: vi.fn().mockResolvedValue({ providerPhoneId: "PN1", e164: "+14165550199" }),
    addNumberToSipTrunk: vi.fn().mockResolvedValue(undefined),
    routeNumber: vi.fn().mockResolvedValue(undefined),
    findTrunkCall: vi.fn().mockResolvedValue("CA1"),
    findInboundCall: vi.fn().mockResolvedValue("CA2"),
    getCallPricing: vi.fn().mockResolvedValue({ providerCostUsd: 0.02, providerPriceUnit: "usd" }),
    getCallTreePricing: vi.fn().mockResolvedValue({ providerCostUsd: 0.05, providerPriceUnit: "usd" }),
    verifyPhone: vi.fn().mockResolvedValue({ verificationSid: "VE1", status: "pending" }),
    checkPhoneVerification: vi.fn().mockResolvedValue("approved"),
    releasePhoneNumber: vi.fn().mockResolvedValue(undefined),
    fetchSipTrunk: vi.fn().mockResolvedValue(undefined),
  };
}

const env = { TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "secret", APP_BASE_URL: "https://app.example.test/", TWILIO_SIP_TRUNK_SID: "TK1" };

describe("createTwilioCarrier", () => {
  it("needs credentials", () => {
    expect(createTwilioCarrier({})).toBeUndefined();
  });

  it("confirms the account by its SIP trunk, and refuses without one", async () => {
    const twilio = fakeTwilio();
    await createTwilioCarrier(env, twilio as unknown as TwilioProvider)!.inventory!.confirmAccount();
    expect(twilio.fetchSipTrunk).toHaveBeenCalledWith({ trunkSid: "TK1" });
    twilio.fetchSipTrunk.mockRejectedValueOnce(Object.assign(new Error("The requested resource was not found"), { status: 404 }));
    await expect(createTwilioCarrier(env, twilio as unknown as TwilioProvider)!.inventory!.confirmAccount()).rejects.toThrow("not found");
    await expect(createTwilioCarrier({ ...env, TWILIO_SIP_TRUNK_SID: "" }, twilio as unknown as TwilioProvider)!.inventory!.confirmAccount()).rejects.toMatchObject({ name: "CarrierSettingMissingError" });
  });

  it("buys a number with the Twilio SMS webhooks and the country's bundle", async () => {
    const twilio = fakeTwilio();
    const carrier = createTwilioCarrier({ ...env, TWILIO_AU_BUNDLE_SID: "BUAU", TWILIO_AU_ADDRESS_SID: "ADAU" }, twilio as unknown as TwilioProvider)!;
    await carrier.inventory!.purchasePhoneNumber({ e164: "+14165550199", countryCode: "CA", kind: "local", label: "LobbyStack b1" });
    expect(twilio.purchasePhoneNumber).toHaveBeenLastCalledWith({ e164: "+14165550199", friendlyName: "LobbyStack b1", smsUrl: "https://app.example.test/api/webhooks/twilio/sms", statusCallbackUrl: "https://app.example.test/api/webhooks/twilio/status" });
    await carrier.inventory!.purchasePhoneNumber({ e164: "+61491570006", countryCode: "AU", kind: "mobile", label: "LobbyStack b1" });
    expect(twilio.purchasePhoneNumber).toHaveBeenLastCalledWith(expect.objectContaining({ bundleSid: "BUAU", addressSid: "ADAU" }));
    await expect(carrier.inventory!.purchasePhoneNumber({ e164: "+447700900123", countryCode: "GB", kind: "mobile", label: "x" })).rejects.toThrow("TWILIO_GB_BUNDLE_SID is required to buy a number in GB");
  });

  it("puts a number on the trunk for the agent and on the voice webhook for the fallback", async () => {
    const twilio = fakeTwilio();
    const routing = createTwilioCarrier(env, twilio as unknown as TwilioProvider)!.routing!;
    expect(routing.missingSetup()).toBeUndefined();
    expect(await routing.routeNumber({ providerPhoneId: "PN1", mode: "receptionist" })).toEqual({ target: "sip-trunk:TK1" });
    expect(twilio.addNumberToSipTrunk).toHaveBeenCalledWith({ trunkSid: "TK1", providerPhoneId: "PN1" });
    expect(await routing.routeNumber({ providerPhoneId: "PN1", mode: "fallback" })).toEqual({ target: "https://app.example.test/api/webhooks/twilio/voice" });
    expect(twilio.routeNumber).toHaveBeenCalledWith({ providerPhoneId: "PN1", trunkSid: "TK1", mode: "fallback", fallbackUrl: "https://app.example.test/api/webhooks/twilio/voice" });
    const untrunked = createTwilioCarrier({ ...env, TWILIO_SIP_TRUNK_SID: "" }, twilio as unknown as TwilioProvider)!;
    expect(untrunked.routing!.missingSetup()).toMatch(/TWILIO_SIP_TRUNK_SID/);
    // Without the trunk there's no telling which trunk call was ours.
    expect(untrunked.callCost!.findLiveCallCost).toBeUndefined();
  });

  it("puts a staff-first number on the staff-first webhook, with a fallback to the agent", async () => {
    const twilio = fakeTwilio();
    const routing = createTwilioCarrier({ ...env, OPENAI_PROJECT_ID: "proj_1" }, twilio as unknown as TwilioProvider)!.routing!;
    expect(await routing.routeNumber({ providerPhoneId: "PN1", mode: "staff_first" })).toEqual({ target: "https://app.example.test/api/webhooks/twilio/staff-first/incoming" });
    expect(twilio.routeNumber).toHaveBeenCalledWith({ providerPhoneId: "PN1", trunkSid: "TK1", mode: "fallback", fallbackUrl: "https://app.example.test/api/webhooks/twilio/staff-first/incoming", errorUrl: "https://app.example.test/api/webhooks/twilio/staff-first/fallback" });
  });

  it("won't ring staff first without the OpenAI project", async () => {
    const twilio = fakeTwilio();
    const routing = createTwilioCarrier(env, twilio as unknown as TwilioProvider)!.routing!;
    await expect(routing.routeNumber({ providerPhoneId: "PN1", mode: "staff_first" })).rejects.toThrow(/OPENAI_PROJECT_ID/);
    expect(twilio.routeNumber).not.toHaveBeenCalled();
  });

  it("prices a GPT-Live call from its trunk leg", async () => {
    const twilio = fakeTwilio();
    const near = new Date("2026-10-01T12:00:00Z");
    expect(await createTwilioCarrier(env, twilio as unknown as TwilioProvider)!.callCost!.findLiveCallCost!({ from: "+14165550134", near })).toEqual({ providerCallId: "CA1", providerCostUsd: 0.02, providerPriceUnit: "usd" });
    expect(twilio.findTrunkCall).toHaveBeenCalledWith({ trunkSid: "TK1", from: "+14165550134", near });
  });

  it("prices a staff-first call from its inbound call, with every leg", async () => {
    const twilio = fakeTwilio();
    twilio.findTrunkCall.mockResolvedValue(undefined);
    const near = new Date("2026-10-01T12:00:00Z");
    const cost = createTwilioCarrier(env, twilio as unknown as TwilioProvider)!.callCost!;
    expect(await cost.findLiveCallCost!({ from: "+14165550134", dialled: ["+14165550123"], near })).toEqual({ providerCallId: "CA2", providerCostUsd: 0.05, providerPriceUnit: "usd" });
    expect(twilio.findInboundCall).toHaveBeenCalledWith({ from: "+14165550134", dialled: ["+14165550123"], near });
    expect(await cost.getCallPricing!({ providerCallId: "CA3" })).toEqual({ providerCostUsd: 0.05, providerPriceUnit: "usd" });
  });

  it("finds no call off the trunk without the business's numbers", async () => {
    const twilio = fakeTwilio();
    twilio.findTrunkCall.mockResolvedValue(undefined);
    expect(await createTwilioCarrier(env, twilio as unknown as TwilioProvider)!.callCost!.findLiveCallCost!({ from: "+14165550134", near: new Date() })).toBeUndefined();
    expect(twilio.findInboundCall).not.toHaveBeenCalled();
  });

  it("calls a number missing only once the account answers for the SIP trunk", async () => {
    const twilio = fakeTwilio();
    const missing = (id: string) => new CarrierNumberMissingError("twilio", id);
    twilio.releasePhoneNumber.mockImplementation(async ({ providerPhoneId }: { providerPhoneId: string }) => { throw missing(providerPhoneId); });
    twilio.addNumberToSipTrunk.mockImplementation(async ({ providerPhoneId }: { providerPhoneId: string }) => { throw missing(providerPhoneId); });
    const carrier = createTwilioCarrier(env, twilio as unknown as TwilioProvider)!;
    await expect(carrier.inventory!.releasePhoneNumber({ providerPhoneId: "PN404" })).rejects.toMatchObject({ name: "CarrierNumberMissingError", providerPhoneId: "PN404" });
    await expect(carrier.routing!.routeNumber({ providerPhoneId: "PN405", mode: "receptionist" })).rejects.toMatchObject({ name: "CarrierNumberMissingError", providerPhoneId: "PN405" });
    expect(twilio.fetchSipTrunk).toHaveBeenCalledWith({ trunkSid: "TK1" });
    // The confirmation holds for a while, so the second number doesn't check again.
    expect(twilio.fetchSipTrunk).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["answers 404, as for another account's credentials", () => Object.assign(new Error("The requested resource /Trunks/TK1 was not found"), { status: 404, code: 20404 })],
    ["answers 401", () => Object.assign(new Error("Authenticate"), { status: 401, code: 20003 })],
    ["can't be reached", () => Object.assign(new Error("getaddrinfo ENOTFOUND trunking.twilio.com"), { code: "ENOTFOUND" })],
  ])("doesn't call a number missing when the SIP trunk %s", async (_label, error) => {
    const twilio = fakeTwilio();
    twilio.releasePhoneNumber.mockRejectedValue(new CarrierNumberMissingError("twilio", "PN404"));
    twilio.routeNumber.mockRejectedValue(new CarrierNumberMissingError("twilio", "PN404"));
    twilio.fetchSipTrunk.mockRejectedValue(error());
    const carrier = createTwilioCarrier(env, twilio as unknown as TwilioProvider)!;
    const unconfirmed = { name: "CarrierAccountUnconfirmedError", carrier: "twilio", providerPhoneId: "PN404", message: expect.stringContaining("TWILIO_SIP_TRUNK_SID") };
    await expect(carrier.inventory!.releasePhoneNumber({ providerPhoneId: "PN404" })).rejects.toMatchObject(unconfirmed);
    await expect(carrier.routing!.routeNumber({ providerPhoneId: "PN404", mode: "fallback" })).rejects.toMatchObject(unconfirmed);
    // A failed confirmation is never kept, so each call checks again.
    expect(twilio.fetchSipTrunk).toHaveBeenCalledTimes(2);
  });

  it("doesn't call a number missing without a SIP trunk to confirm the account", async () => {
    const twilio = fakeTwilio();
    twilio.releasePhoneNumber.mockRejectedValue(new CarrierNumberMissingError("twilio", "PN404"));
    await expect(createTwilioCarrier({ ...env, TWILIO_SIP_TRUNK_SID: "" }, twilio as unknown as TwilioProvider)!.inventory!.releasePhoneNumber({ providerPhoneId: "PN404" })).rejects.toMatchObject({
      name: "CarrierAccountUnconfirmedError",
      message: "twilio has no number PN404, but TWILIO_SIP_TRUNK_SID isn't set, so this deployment can't confirm the twilio account. The number is left as it is. Set TWILIO_SIP_TRUNK_SID to mark missing numbers released.",
    });
    expect(twilio.fetchSipTrunk).not.toHaveBeenCalled();
  });

  it("verifies through the Verify service only when one is set", async () => {
    const twilio = fakeTwilio();
    expect(createTwilioCarrier(env, twilio as unknown as TwilioProvider)!.verifier).toBeUndefined();
    const verifier = createTwilioCarrier({ ...env, TWILIO_VERIFY_SERVICE_SID: "VA1" }, twilio as unknown as TwilioProvider)!.verifier!;
    expect(await verifier.sendCode({ to: "+14165550134", locale: "fr" })).toEqual({ sid: "VE1" });
    expect(twilio.verifyPhone).toHaveBeenCalledWith({ to: "+14165550134", serviceSid: "VA1", locale: "fr" });
    expect(await verifier.checkCode({ to: "+14165550134", code: "123456" })).toBe("approved");
  });
});

describe("Twilio status callbacks and the alert sender", () => {
  it("tags the status callback with the row ids", () => {
    expect(twilioStatusCallbackUrl({ messageId: "m1" }, { TWILIO_STATUS_CALLBACK_URL: "https://app.example.test/api/webhooks/twilio/status" })).toBe("https://app.example.test/api/webhooks/twilio/status?messageId=m1");
    expect(twilioStatusCallbackUrl({ messageId: "m1" }, {})).toBeUndefined();
  });

  it("builds the alert sender only with its restricted key and number", () => {
    expect(createTwilioAlertSms({ TWILIO_ALERT_ACCOUNT_SID: "AC2", TWILIO_ALERT_API_KEY_SID: "SK1", TWILIO_ALERT_API_KEY_SECRET: "s" })).toBeUndefined();
    const alert = createTwilioAlertSms({ TWILIO_ALERT_ACCOUNT_SID: "AC2", TWILIO_ALERT_API_KEY_SID: "SK1", TWILIO_ALERT_API_KEY_SECRET: "s", TWILIO_ALERT_SMS_FROM: "+18885550100" })!;
    expect(alert.from).toBe("+18885550100");
    expect(() => alert.sendSms({ to: "+14165550134", from: "+14165550199", body: "x" })).toThrow("Restricted alert provider cannot use another sender.");
  });
});

describe("transferredCalls", () => {
  const parentCallId = "CA0123456789abcdef0123456789abcdef";
  const now = new Date("2026-12-10T12:00:00Z");
  const maxMs = 30 * 60_000;
  const leg = (overrides: Partial<TwilioCallLeg> = {}): TwilioCallLeg => ({ sid: "CAchild", status: "in-progress", direction: "trunking-originating", trunkSid: "TK1", phoneNumberSid: "PN1", parentCallSid: parentCallId, startTime: new Date(now.getTime() - maxMs - 1_000), ...overrides });
  // A null parent is a call the account doesn't have.
  const setup = (children: TwilioCallLeg[], parent: TwilioCallLeg | null = leg({ sid: parentCallId, status: "completed", parentCallSid: null })) => {
    const twilio = { ...fakeTwilio(), getCallLeg: vi.fn().mockResolvedValue(parent ?? undefined), listChildCalls: vi.fn().mockResolvedValue(children), endCall: vi.fn().mockResolvedValue(true) };
    const limiter = createTwilioCarrier(env, twilio as unknown as TwilioProvider)!.transferredCalls!;
    return { twilio, end: () => limiter.endTransferredLegs({ parentCallId, providerPhoneIds: ["PN1"], maxMs, now }) };
  };

  it("completes a transferred leg in progress past the cap", async () => {
    const { twilio, end } = setup([leg()]);
    await expect(end()).resolves.toEqual({ status: "checked", ended: ["CAchild"] });
    expect(twilio.listChildCalls).toHaveBeenCalledWith({ parentCallId });
    expect(twilio.endCall).toHaveBeenCalledWith({ providerCallId: "CAchild", status: "completed" });
  });

  it("cancels a leg still ringing past the cap", async () => {
    const { twilio, end } = setup([leg({ status: "ringing" })]);
    await end();
    expect(twilio.endCall).toHaveBeenCalledWith({ providerCallId: "CAchild", status: "canceled" });
  });

  it("leaves ended legs alone, and reports none when there's no leg", async () => {
    const { twilio, end } = setup([leg({ status: "completed" }), leg({ sid: "CAnoanswer", status: "no-answer" })]);
    await expect(end()).resolves.toEqual({ status: "checked", ended: [] });
    expect(twilio.endCall).not.toHaveBeenCalled();
    await expect(setup([]).end()).resolves.toEqual({ status: "checked", ended: [] });
  });

  it("doesn't count a leg that ended between the listing and the update", async () => {
    const { twilio, end } = setup([leg()]);
    twilio.endCall.mockResolvedValue(false);
    await expect(end()).resolves.toEqual({ status: "checked", ended: [] });
  });

  it("waits for a leg that hasn't run the cap, and a minute for one not started", async () => {
    const startTime = new Date(now.getTime() - 60_000);
    const { twilio, end } = setup([leg({ startTime }), leg({ sid: "CAqueued", status: "queued", startTime: null })]);
    await expect(end()).resolves.toEqual({ status: "checked", ended: [], waitUntil: new Date(now.getTime() + 60_000) });
    expect(twilio.endCall).not.toHaveBeenCalled();
    await expect(setup([leg({ startTime })]).end()).resolves.toEqual({ status: "checked", ended: [], waitUntil: new Date(startTime.getTime() + maxMs) });
  });

  it("touches nothing when the parent isn't a trunk call on the business's number", async () => {
    for (const parent of [null, leg({ sid: parentCallId, trunkSid: "TK_other" }), leg({ sid: parentCallId, phoneNumberSid: "PN_other" }), leg({ sid: parentCallId, direction: "inbound" })]) {
      const { twilio, end } = setup([leg()], parent);
      await expect(end()).resolves.toEqual({ status: "not_ours" });
      expect(twilio.endCall).not.toHaveBeenCalled();
    }
  });

  it("skips a child leg on another trunk or number", async () => {
    const { twilio, end } = setup([leg({ sid: "CAa", trunkSid: "TK_other" }), leg({ sid: "CAb", phoneNumberSid: "PN_other" }), leg({ sid: "CAc", phoneNumberSid: null })]);
    await expect(end()).resolves.toEqual({ status: "checked", ended: [] });
    expect(twilio.endCall).not.toHaveBeenCalled();
  });

  it("lets a Twilio error through, so the job retries", async () => {
    const { twilio, end } = setup([leg()]);
    twilio.endCall.mockRejectedValue(new Error("Twilio 503"));
    await expect(end()).rejects.toThrow("Twilio 503");
  });

  it("isn't offered without a trunk", () => {
    expect(createTwilioCarrier({ ...env, TWILIO_SIP_TRUNK_SID: "" }, fakeTwilio() as unknown as TwilioProvider)!.transferredCalls).toBeUndefined();
  });
});
