import { describe, expect, it } from "vitest";

import { alertSmsFrom, carrierSellsIn, countryRegistration, numberCarriersConfigured, numberCountryReady, numbersCarrierFor, parseCountryRoutes, sipAddress, telephonyRoutes } from "./config";

describe("sipAddress", () => {
  it("asks for TLS and SRTP in the URI", () => {
    expect(sipAddress({ OPENAI_PROJECT_ID: " proj_1 " })).toBe("sip:proj_1@sip.api.openai.com;transport=tls;secure=true");
  });

  it("is undefined without the project", () => {
    expect(sipAddress({})).toBeUndefined();
  });
});

describe("telephony routing settings", () => {
  it("sends everything to Twilio when nothing is set", () => {
    const routes = telephonyRoutes({});
    expect(routes).toEqual({ numbers: { byCountry: {}, fallback: "twilio" }, verify: "twilio", lookup: "twilio", alertSms: "twilio" });
    expect(numbersCarrierFor(routes, "US")).toBe("twilio");
  });

  it("routes number search and purchase by country, with * for the rest", () => {
    const routes = telephonyRoutes({ TELEPHONY_NUMBERS: " us:Telnyx, AU:twilio ,*:telnyx", TELEPHONY_VERIFY: "telnyx", TELEPHONY_LOOKUP: "TWILIO", TELEPHONY_ALERT_SMS: "" });
    expect(routes.numbers).toEqual({ byCountry: { US: "telnyx", AU: "twilio" }, fallback: "telnyx" });
    expect(numbersCarrierFor(routes, "us")).toBe("telnyx");
    expect(numbersCarrierFor(routes, "AU")).toBe("twilio");
    expect(numbersCarrierFor(routes, "GB")).toBe("telnyx");
    expect([routes.verify, routes.lookup, routes.alertSms]).toEqual(["telnyx", "twilio", "twilio"]);
  });

  it("refuses an unknown carrier, a malformed entry and a country listed twice", () => {
    expect(() => parseCountryRoutes("US:vonage")).toThrow('TELEPHONY_NUMBERS must be one of twilio, telnyx, zadarma, not "vonage".');
    expect(() => parseCountryRoutes("USA:telnyx")).toThrow("malformed entry");
    expect(() => parseCountryRoutes("telnyx")).toThrow("malformed entry");
    expect(() => parseCountryRoutes("US:telnyx,us:twilio")).toThrow("lists US twice");
    expect(() => parseCountryRoutes("*:telnyx,*:twilio")).toThrow("lists * twice");
    expect(() => telephonyRoutes({ TELEPHONY_VERIFY: "plivo" })).toThrow("TELEPHONY_VERIFY");
  });

  it("asks each country's carrier for its own registration", () => {
    expect(countryRegistration("twilio", "US", {})).toBeNull();
    expect(countryRegistration("twilio", "AU", { TWILIO_AU_BUNDLE_SID: "BU1" })).toEqual({ missing: ["TWILIO_AU_ADDRESS_SID"] });
    expect(countryRegistration("telnyx", "GB", {})).toEqual({ missing: ["TELNYX_GB_REQUIREMENT_GROUP_ID"] });
    expect(countryRegistration("telnyx", "GB", { TELNYX_GB_REQUIREMENT_GROUP_ID: "rg_1" })).toEqual({ missing: [] });
    // A UK number from Telnyx needs Telnyx's requirement group, not Twilio's bundle.
    expect(numberCountryReady("GB", { TWILIO_GB_BUNDLE_SID: "BU1", TELEPHONY_NUMBERS: "GB:telnyx" })).toBe(false);
    expect(numberCountryReady("GB", { TELNYX_GB_REQUIREMENT_GROUP_ID: "rg_1", TELEPHONY_NUMBERS: "GB:telnyx" })).toBe(true);
    expect(numberCountryReady("GB", { TWILIO_GB_BUNDLE_SID: "BU1" })).toBe(true);
  });

  it("keeps a blank setting on Twilio alone, whatever other carriers have credentials", () => {
    const env = { TELNYX_API_KEY: "KEY", ZADARMA_API_KEY: "KEY", ZADARMA_API_SECRET: "SECRET", ZADARMA_DOCUMENTS_GROUP_ID: "5" };
    expect(telephonyRoutes(env).numbers).toEqual({ byCountry: {}, fallback: "twilio" });
    expect(numberCarriersConfigured(env)).toBe(false);
    expect(numberCountryReady("RS", env)).toBe(false);
  });

  it("sells Serbian numbers only through a carrier the operator routes Serbia to", () => {
    expect(carrierSellsIn("twilio", "RS")).toBe(false);
    expect(carrierSellsIn("twilio", "rs")).toBe(false);
    expect(carrierSellsIn("twilio", "US")).toBe(true);
    expect(carrierSellsIn("zadarma", "RS")).toBe(true);
    // Zadarma is wanted for Serbia only, so *:zadarma doesn't sell the UK or the US through it.
    expect(carrierSellsIn("zadarma", "GB")).toBe(false);
    expect(numberCountryReady("US", { TELEPHONY_NUMBERS: "*:zadarma", ZADARMA_DOCUMENTS_GROUP_ID: "5" })).toBe(false);
    expect(countryRegistration("zadarma", "RS", {})).toEqual({ missing: ["ZADARMA_DOCUMENTS_GROUP_ID"] });
    expect(numberCountryReady("RS", { TELEPHONY_NUMBERS: "RS:zadarma" })).toBe(false);
    expect(numberCountryReady("RS", { TELEPHONY_NUMBERS: "RS:zadarma", ZADARMA_DOCUMENTS_GROUP_ID: "5" })).toBe(true);
    expect(numberCarriersConfigured({ ZADARMA_API_KEY: "KEY", ZADARMA_API_SECRET: "SECRET", TELEPHONY_NUMBERS: "RS:zadarma" })).toBe(true);
  });

  it("can search numbers when any carrier the routes name has credentials", () => {
    expect(numberCarriersConfigured({})).toBe(false);
    expect(numberCarriersConfigured({ TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "t" })).toBe(true);
    expect(numberCarriersConfigured({ TELNYX_API_KEY: "KEY" })).toBe(false);
    expect(numberCarriersConfigured({ TELNYX_API_KEY: "KEY", TELEPHONY_NUMBERS: "US:telnyx" })).toBe(true);
  });

  it("reads the shared sender from TELEPHONY_ALERT_SMS_FROM, then the older Twilio name", () => {
    expect(alertSmsFrom({ TWILIO_ALERT_SMS_FROM: "+18885550100" })).toBe("+18885550100");
    expect(alertSmsFrom({ TELEPHONY_ALERT_SMS_FROM: "+18885550199", TWILIO_ALERT_SMS_FROM: "+18885550100" })).toBe("+18885550199");
    expect(alertSmsFrom({})).toBeNull();
  });
});
