import { describe, expect, it } from "vitest";

import { countryCodeForBusinessTimezone, countryCodeForTimezone, resolveBusinessNumberMarket } from "./phoneNumberMarket";

describe("resolveBusinessNumberMarket", () => {
  it("prefers an explicit supported selection over the workspace location", () => {
    expect(resolveBusinessNumberMarket({ selection: { countryCode: "GB", areaCode: "020" }, timezone: "America/Toronto" })).toEqual({
      countryCode: "GB",
      areaCode: "020",
      source: "selection",
    });
  });

  it("derives a supported country from the workspace timezone when no selection is given", () => {
    expect(resolveBusinessNumberMarket({ timezone: "America/Toronto" })).toEqual({ countryCode: "CA", source: "business_location" });
    expect(resolveBusinessNumberMarket({ timezone: "America/Los_Angeles" })).toEqual({ countryCode: "US", source: "business_location" });
    expect(resolveBusinessNumberMarket({ timezone: "Europe/London" })).toEqual({ countryCode: "GB", source: "business_location" });
    expect(resolveBusinessNumberMarket({ timezone: "Australia/Sydney" })).toEqual({ countryCode: "AU", source: "business_location" });
    expect(resolveBusinessNumberMarket({ timezone: "America/Puerto_Rico" })).toEqual({ countryCode: "PR", source: "business_location" });
  });

  it("falls back to the default supported country without a personal phone or mapped location", () => {
    expect(resolveBusinessNumberMarket({ timezone: "Europe/Paris" })).toEqual({ countryCode: "US", source: "default" });
    expect(resolveBusinessNumberMarket({ timezone: null })).toEqual({ countryCode: "US", source: "default" });
    expect(resolveBusinessNumberMarket({ selection: { countryCode: "FR" }, timezone: "UTC" })).toEqual({ countryCode: "US", source: "default" });
  });
});

describe("countryCodeForBusinessTimezone", () => {
  it("starts a Crown Dependency on GB numbers, and reads the old names of Adak and Hobart", () => {
    expect(countryCodeForBusinessTimezone("Europe/Guernsey")).toBe("GB");
    expect(countryCodeForTimezone("Europe/Guernsey")).toBe("GG");
    expect(countryCodeForTimezone("America/Atka")).toBe("US");
    expect(countryCodeForTimezone("Australia/Currie")).toBe("AU");
  });

  it.each(["America/Dawson_Creek", "America/Fort_Nelson", "America/Montreal"])("recognizes Canadian zone %s", timezone => {
    expect(countryCodeForBusinessTimezone(timezone)).toBe("CA");
  });
  it.each(["America/Mexico_City", "America/Sao_Paulo", "America/Bogota"])("does not infer US from %s", timezone => {
    expect(countryCodeForBusinessTimezone(timezone)).toBeUndefined();
    expect(resolveBusinessNumberMarket({ timezone }).source).toBe("default");
  });
  it("ignores unmapped and empty timezones", () => {
    expect(countryCodeForBusinessTimezone("UTC")).toBeUndefined();
    expect(countryCodeForBusinessTimezone("")).toBeUndefined();
    expect(countryCodeForBusinessTimezone(null)).toBeUndefined();
  });
});

describe("countryCodeForTimezone", () => {
  it.each([
    ["Europe/Belgrade", "RS"], ["America/Toronto", "CA"], ["America/New_York", "US"], ["Europe/Paris", "FR"], ["Europe/Ljubljana", "SI"],
    ["Asia/Kolkata", "IN"], ["Asia/Calcutta", "IN"], ["Europe/Kiev", "UA"], ["US/Eastern", "US"], ["America/Montreal", "CA"], ["America/Puerto_Rico", "PR"],
  ])("maps %s to %s", (timezone, country) => {
    expect(countryCodeForTimezone(timezone)).toBe(country);
  });

  it("knows the country of every zone the runtime lists", () => {
    const unmapped = Intl.supportedValuesOf("timeZone").filter((zone) => !countryCodeForTimezone(zone));
    expect(unmapped).toEqual([]);
  });

  it("gives no country for UTC, an unknown zone, or nothing", () => {
    expect(countryCodeForTimezone("UTC")).toBeUndefined();
    expect(countryCodeForTimezone("Mars/Olympus")).toBeUndefined();
    expect(countryCodeForTimezone(" ")).toBeUndefined();
    expect(countryCodeForTimezone(undefined)).toBeUndefined();
  });

  it("keeps the number market to the countries with numbers", () => {
    expect(countryCodeForBusinessTimezone("Europe/Belgrade")).toBe("RS");
    expect(countryCodeForBusinessTimezone("Europe/Paris")).toBeUndefined();
    expect(countryCodeForBusinessTimezone("Pacific/Honolulu")).toBe("US");
  });
});
