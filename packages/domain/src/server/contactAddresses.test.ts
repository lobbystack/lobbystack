import { describe, expect, it } from "vitest";

import { contactAddressFromApi, normalizeContactAddress, sameContactAddress, serializeContactAddress } from "./contactAddresses";

describe("normalizeContactAddress", () => {
  it("trims fields, drops empty lines and capitalizes the country", () => {
    expect(normalizeContactAddress({ lines: [" 12 King St W ", " ", "Suite 400"], city: " Toronto ", region: "", postalCode: null, country: "ca" }))
      .toEqual({ lines: ["12 King St W", "Suite 400"], city: "Toronto", region: null, postalCode: null, country: "CA" });
  });

  it("turns an address with nothing in it into null, which removes it", () => {
    expect(normalizeContactAddress({ lines: ["", " "], city: " ", region: null, postalCode: "", country: "" })).toBeNull();
    expect(normalizeContactAddress(null)).toBeNull();
  });

  it("refuses an unknown country and too many lines", () => {
    expect(() => normalizeContactAddress({ country: "XX" })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => normalizeContactAddress({ lines: ["1", "2", "3", "4"] })).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe("the API's address", () => {
  it("maps postal_code both ways and fills missing fields with null", () => {
    const address = contactAddressFromApi({ city: "Lyon", postal_code: "69001" });
    expect(address).toEqual({ lines: [], city: "Lyon", region: null, postalCode: "69001", country: null });
    expect(serializeContactAddress(address)).toEqual({ lines: [], city: "Lyon", region: null, postal_code: "69001", country: null });
    expect(contactAddressFromApi(null)).toBeNull();
    expect(serializeContactAddress(null)).toBeNull();
  });

  it("compares addresses field by field", () => {
    const lyon = { lines: ["1 Rue"], city: "Lyon", region: null, postalCode: null, country: "FR" };
    expect(sameContactAddress(lyon, { ...lyon, lines: ["1 Rue"] })).toBe(true);
    expect(sameContactAddress(lyon, { ...lyon, city: "Paris" })).toBe(false);
    expect(sameContactAddress(lyon, null)).toBe(false);
    expect(sameContactAddress(null, null)).toBe(true);
  });
});
