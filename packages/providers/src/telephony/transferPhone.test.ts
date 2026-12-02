import { describe, expect, it } from "vitest";

import { isTrialTransferPhone, transferPhoneRefusal } from "./transferPhone";

describe("transferPhoneRefusal", () => {
  it("accepts ordinary landlines and mobiles in allowed countries", () => {
    for (const phone of ["+14165550100", "+12125550100", "+442079460000", "+33612345678", "+4915112345678", "+6421123456"]) expect(transferPhoneRefusal(phone)).toBeNull();
  });

  it("refuses UK 070 personal numbers and 09 and 087 premium lines", () => {
    expect(transferPhoneRefusal("+447000123456")).toBe("number_type");
    expect(transferPhoneRefusal("+449098790000")).toBe("number_type");
    expect(transferPhoneRefusal("+448712345678")).toBe("number_type");
  });

  it("refuses premium-rate and shared-cost ranges in the other allowed countries", () => {
    for (const phone of ["+19005550100", "+15005550006", "+33891234567", "+491801234567", "+39899123456", "+34803123456", "+351760123456", "+64900123456", "+81990123456", "+381901234567"]) expect(transferPhoneRefusal(phone)).toBe("number_type");
  });

  it("keeps UK 03 and VoIP numbers, which businesses use as their lines", () => {
    expect(transferPhoneRefusal("+443001234567")).toBeNull();
    expect(transferPhoneRefusal("+445612345678")).toBeNull();
  });

  it("refuses countries that share an allowed calling code", () => {
    expect(transferPhoneRefusal("+447797123456")).toBe("country");
    expect(transferPhoneRefusal("+18765550100")).toBe("country");
    expect(transferPhoneRefusal("+79161234567")).toBe("country");
  });
});

describe("isTrialTransferPhone", () => {
  it("allows ordinary US and Canadian numbers only", () => {
    expect(isTrialTransferPhone("+14165550100")).toBe(true);
    expect(isTrialTransferPhone("+442079460000")).toBe(false);
    expect(isTrialTransferPhone("+19005550100")).toBe(false);
  });
});
