import { describe, expect, it } from "vitest";

import { neutralRefusal, neutralRefusalReasons, publicRefusalCode, publicRefusals, refusalReason } from "./publicRefusals";
import { claimRefusal, refused } from "./phoneNumbers";
import { lineTypeRefusal } from "./phoneVerification";

describe("neutral refusals", () => {
  it.each([
    ...["trial_already_used", "trial_ip_limited", "trial_device_limited", "trial_not_available", "trial_country_mismatch"].map((reason) => [reason, "number_trial_unavailable"]),
    ...["number_country_restricted", "number_country_unavailable", "number_country_unknown", "number_country_mismatch"].map((reason) => [reason, "number_country_unavailable"]),
    ...["phone_voip_refused", "phone_not_mobile", "phone_country_mismatch", "phone_country_unsupported", "trial_phone_used"].map((reason) => [reason, "phone_not_accepted"]),
  ])("shows %s as %s, with its status and message, and keeps the reason", (reason, code) => {
    const error = neutralRefusal(reason);
    const shown = publicRefusals[code as keyof typeof publicRefusals];
    expect(error).toMatchObject({ status: shown.status, code, message: shown.message, reason });
    expect(refusalReason(error)).toBe(reason);
  });

  it("lists every reason it maps", () => {
    expect(neutralRefusalReasons).toHaveLength(15);
    // A trial registration without a verified mobile reads as any phone the step won't take.
    expect(publicRefusalCode("trial_phone_missing")).toBe("phone_not_accepted");
  });

  it("leaves the other refusals as they are", () => {
    for (const code of ["email_verification_required", "phone_verification_required", "dedicated_number_requires_paid_plan", "number_claim_rate_limited", null, undefined]) expect(publicRefusalCode(code)).toBeNull();
    expect(refusalReason(Object.assign(new Error("Too many."), { reason: "number_claim_rate_limited" }))).toBeUndefined();
    expect(() => neutralRefusal("number_claim_rate_limited")).toThrow();
  });

  it("never says why in a message", () => {
    for (const { message } of Object.values(publicRefusals)) expect(message).not.toMatch(/time zone|device|network|internet|landline|country|trial|already/i);
  });

  it("makes the claim checks' trial and country reasons neutral, including those the database raises", () => {
    expect(refused("trial_ip_limited")).toMatchObject({ status: 409, code: "number_trial_unavailable", reason: "trial_ip_limited" });
    expect(refused("number_country_unknown")).toMatchObject({ status: 403, code: "number_country_unavailable", reason: "number_country_unknown" });
    expect(claimRefusal(new Error("Failed query", { cause: new Error("trial_device_limited") }))).toMatchObject({ code: "number_trial_unavailable", reason: "trial_device_limited" });
    expect(refused("email_verification_required")).toMatchObject({ status: 409, code: "email_verification_required" });
  });

  it("refuses an internet number or a landline at the phone step without saying which", () => {
    for (const lineType of ["fixedVoip", "nonFixedVoip", "landline"]) expect(lineTypeRefusal(lineType, true)).toMatchObject({ status: 422, code: "phone_not_accepted", message: "This number can't be verified. Try another one." });
  });
});
