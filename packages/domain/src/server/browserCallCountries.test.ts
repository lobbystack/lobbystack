import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ recordProductEventBestEffort: vi.fn() }));
vi.mock("./productEvents", () => ({ recordProductEventBestEffort: mocks.recordProductEventBestEffort }));

import { browserCallAllowed, browserCallCountries, recordBrowserCallRefused, type CoveredBrowserCall } from "./browserCallCountries";

const cloud = { DEPLOYMENT_MODE: "cloud" } as NodeJS.ProcessEnv;
const covered: CoveredBrowserCall[] = ["landing_demo", "host_site_widget", "dashboard_test_call", "prospect_demo"];

beforeEach(() => vi.clearAllMocks());

describe("browserCallCountries", () => {
  it("follows the number step's lists, so a country that opens for numbers opens for calls", () => {
    expect(browserCallCountries(cloud)).toEqual(["US", "CA", "PR"]);
    // A registration country counts once its carrier has credentials.
    const withFrance = { ...cloud, NUMBER_REGISTRATION_COUNTRIES: "FR", TWILIO_ACCOUNT_SID: `AC${"0".repeat(32)}`, TWILIO_AUTH_TOKEN: "token" } as NodeJS.ProcessEnv;
    expect(browserCallCountries(withFrance)).toContain("FR");
    expect(browserCallCountries({ ...cloud, NUMBER_REGISTRATION_COUNTRIES: "FR" } as NodeJS.ProcessEnv)).not.toContain("FR");
  });
});

describe("browserCallAllowed", () => {
  it("allows covered calls from a country where numbers are sold, and refuses them elsewhere", () => {
    for (const call of covered) {
      expect(browserCallAllowed({ call, country: "US", env: cloud })).toBe(true);
      expect(browserCallAllowed({ call, country: "ca", env: cloud })).toBe(true);
      expect(browserCallAllowed({ call, country: "BD", env: cloud })).toBe(false);
    }
  });

  it("refuses Cloudflare's unknown and Tor codes", () => {
    expect(browserCallAllowed({ call: "landing_demo", country: "XX", env: cloud })).toBe(false);
    expect(browserCallAllowed({ call: "landing_demo", country: "T1", env: cloud })).toBe(false);
  });

  it("allows a call when no trusted country came with it", () => {
    expect(browserCallAllowed({ call: "landing_demo", country: undefined, env: cloud })).toBe(true);
  });

  it("never restricts a self-hosted or local deployment", () => {
    for (const env of [{}, { DEPLOYMENT_MODE: "self_hosted_standard" }, { DEPLOYMENT_MODE: "development" }] as NodeJS.ProcessEnv[]) {
      expect(browserCallAllowed({ call: "landing_demo", country: "BD", env })).toBe(true);
    }
  });

  it("leaves a customer's own widget alone", () => {
    expect(browserCallAllowed({ call: null, country: "BD", env: cloud })).toBe(true);
  });

  it("allows a dashboard test call from anywhere once the business has a number", () => {
    expect(browserCallAllowed({ call: "dashboard_test_call", country: "BD", businessHasPhoneNumber: true, env: cloud })).toBe(true);
    expect(browserCallAllowed({ call: "dashboard_test_call", country: "BD", businessHasPhoneNumber: false, env: cloud })).toBe(false);
    // The exception is the dashboard's alone.
    expect(browserCallAllowed({ call: "prospect_demo", country: "BD", businessHasPhoneNumber: true, env: cloud })).toBe(false);
  });
});

describe("recordBrowserCallRefused", () => {
  it("records the call's kind and the country, and nothing about the visitor", async () => {
    const context = { db: {} } as never;
    await recordBrowserCallRefused(context, { businessId: "biz_1", call: "landing_demo", countryCode: "BD" });
    expect(mocks.recordProductEventBestEffort).toHaveBeenCalledWith(context, expect.objectContaining({
      name: "voice.browser_call_refused",
      businessId: "biz_1",
      properties: { widgetKind: "landing_demo", countryCode: "BD" },
    }));
  });
});
